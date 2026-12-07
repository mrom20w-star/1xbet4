/// <reference types="node" />
import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

// Server-only signing secret (never exposed to browser clients)
const SESSION_SECRET =
  process.env.SESSION_SECRET?.trim() || crypto.randomBytes(32).toString('hex');

interface ServerPlatformSettings {
  platformName: string;
  minDeposit: number;
  maxDeposit: number;
  minBet: number;
  maxBet: number;
  minDepositForWithdraw: number;
  showPredictions: boolean;
  crashNextPoint: number | null;
  appleRigMode: 'fair' | 'force_win' | 'force_loss';
  maintenanceMode: boolean;
  announcement: string;
}

const DEFAULT_SETTINGS: ServerPlatformSettings = {
  platformName: '1XBET',
  minDeposit: 350,
  maxDeposit: 30000,
  minBet: 10,
  maxBet: 5000,
  minDepositForWithdraw: 350,
  showPredictions: true,
  crashNextPoint: null,
  appleRigMode: 'fair',
  maintenanceMode: false,
  announcement: '',
};

const COMBINED_WALLETS = '01123229607 / 01062097463';

const LOCKED_PAYMENT_METHODS = Object.freeze([
  Object.freeze({
    id: 'pm-vodafone',
    key: 'vodafone_cash',
    label: 'فودافون كاش',
    wallet_value: COMBINED_WALLETS,
    category: 'recommended',
    allow_deposit: true,
    allow_withdraw: true,
    min_deposit: 350,
    min_withdraw: 50,
    accentColor: '#e60000',
  }),
  Object.freeze({
    id: 'pm-orange',
    key: 'orange_cash',
    label: 'أورانج كاش',
    wallet_value: COMBINED_WALLETS,
    category: 'recommended',
    allow_deposit: true,
    allow_withdraw: true,
    min_deposit: 350,
    min_withdraw: 50,
    accentColor: '#ff7900',
  }),
  Object.freeze({
    id: 'pm-etisalat',
    key: 'etisalat_cash',
    label: 'اتصالات كاش',
    wallet_value: COMBINED_WALLETS,
    category: 'recommended',
    allow_deposit: true,
    allow_withdraw: true,
    min_deposit: 350,
    min_withdraw: 50,
    accentColor: '#6db33f',
  }),
]);

// Server-authoritative settings (immune to unauthenticated RTDB writes)
let authoritativeSettings: ServerPlatformSettings = { ...DEFAULT_SETTINGS };

// First-run claimed admin credential fallback (overridden whenever ADMIN_PASSCODE is configured)
let claimedAdminCredential: { salt: string; hashHex: string } | null = null;

// Brute-force protection per IP
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILED_ATTEMPTS = 6;
const loginAttempts = new Map<string, { count: number; resetAt: number }>();

// General API rate-limiter per IP (sliding 1-minute window)
const apiRateMap = new Map<string, { count: number; resetAt: number }>();
const MAX_API_PER_MINUTE = 240;

// Server-authoritative banned account set (blocks external RTDB ban tampering)
const bannedAccounts = new Set<string>();

// Active SSE subscribers for live settings push
const sseClients = new Set<Response>();

function getEnvPasscode(): string {
  return process.env.ADMIN_PASSCODE?.trim() || '';
}

function sha256Digest(val: string): Buffer {
  return crypto.createHash('sha256').update(val, 'utf8').digest();
}

function verifyPasswordAgainstEnv(candidate: string, expected: string): boolean {
  const a = sha256Digest(candidate);
  const b = sha256Digest(expected);
  return crypto.timingSafeEqual(a, b);
}

function hashWithScrypt(password: string, saltHex: string): string {
  return crypto.scryptSync(password, saltHex, 64).toString('hex');
}

function verifyScrypt(password: string, cred: { salt: string; hashHex: string }): boolean {
  const computed = Buffer.from(hashWithScrypt(password, cred.salt), 'hex');
  const expected = Buffer.from(cred.hashHex, 'hex');
  if (computed.length !== expected.length) return false;
  return crypto.timingSafeEqual(computed, expected);
}

function issueAdminToken(): string {
  const payload = Buffer.from(
    JSON.stringify({
      role: 'admin',
      iat: Date.now(),
      exp: Date.now() + 4 * 60 * 60 * 1000,
      nonce: crypto.randomBytes(8).toString('hex'),
    }),
    'utf8'
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(payload)
    .digest('base64url');
  return `${payload}.${sig}`;
}

function verifyAdminToken(token: string): boolean {
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return false;

  const expectedSig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(payloadB64)
    .digest('base64url');

  const actualBuf = Buffer.from(sigB64, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    return false;
  }

  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
      role?: string;
      exp?: number;
    };
    return parsed.role === 'admin' && typeof parsed.exp === 'number' && parsed.exp > Date.now();
  } catch {
    return false;
  }
}

function getClientIp(req: Request): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

function isRateLimited(ip: string): boolean {
  const entry = loginAttempts.get(ip);
  if (!entry) return false;
  if (Date.now() > entry.resetAt) {
    loginAttempts.delete(ip);
    return false;
  }
  return entry.count >= MAX_FAILED_ATTEMPTS;
}

function recordFailedAttempt(ip: string): void {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now > entry.resetAt) {
    loginAttempts.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

function clearFailedAttempts(ip: string): void {
  loginAttempts.delete(ip);
}

function computeBanSeal(accountNumber: string, banned: boolean): string {
  return crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(`ban:${accountNumber}:${banned ? '1' : '0'}`)
    .digest('hex')
    .slice(0, 24);
}

function verifyBanSeal(accountNumber: string, seal: string): boolean {
  if (!accountNumber || !seal || seal.length !== 24) return false;
  const expected = computeBanSeal(accountNumber, true);
  const a = Buffer.from(seal, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function verifySameOrigin(req: Request, res: Response, next: NextFunction): void {
  const origin = req.headers.origin;
  if (origin) {
    const rawHost = (req.headers['x-forwarded-host'] || req.headers.host || '') as string;
    const expectedHost = rawHost.split(',')[0].trim().toLowerCase();
    try {
      const originHost = new URL(origin).host.toLowerCase();
      if (expectedHost && originHost !== expectedHost) {
        res.status(403).json({ error: 'Cross-origin admin request blocked' });
        return;
      }
    } catch {
      res.status(403).json({ error: 'Invalid origin header' });
      return;
    }
  }
  next();
}

function requireAdminBearer(req: Request, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  const token = authHeader.slice(7).trim();
  if (!verifyAdminToken(token)) {
    res.status(401).json({ error: 'Invalid or expired admin session' });
    return;
  }
  next();
}

function sanitizeSettingsPatch(
  raw: Record<string, unknown>,
  base: ServerPlatformSettings
): ServerPlatformSettings {
  const platformName =
    typeof raw.platformName === 'string' && raw.platformName.trim().length > 0
      ? raw.platformName.trim().slice(0, 32)
      : base.platformName;

  const num = (val: unknown, fallback: number, min: number, max: number): number => {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n * 100) / 100));
  };

  const minDeposit = num(raw.minDeposit, base.minDeposit, 1, 100000);
  const maxDeposit = Math.max(minDeposit, num(raw.maxDeposit, base.maxDeposit, 100, 1000000));
  const minBet = num(raw.minBet, base.minBet, 1, 100000);
  const maxBet = Math.max(minBet, num(raw.maxBet, base.maxBet, 10, 1000000));
  const minDepositForWithdraw = num(
    raw.minDepositForWithdraw,
    base.minDepositForWithdraw,
    0,
    100000
  );

  let crashNextPoint: number | null = base.crashNextPoint;
  if (raw.crashNextPoint === null || raw.crashNextPoint === '') {
    crashNextPoint = null;
  } else if (raw.crashNextPoint !== undefined) {
    const c = Number(raw.crashNextPoint);
    crashNextPoint = Number.isFinite(c) && c >= 1 && c <= 1000 ? Math.round(c * 100) / 100 : null;
  }

  const appleRigMode: ServerPlatformSettings['appleRigMode'] =
    raw.appleRigMode === 'force_win' ||
    raw.appleRigMode === 'force_loss' ||
    raw.appleRigMode === 'fair'
      ? raw.appleRigMode
      : base.appleRigMode;

  const showPredictions =
    typeof raw.showPredictions === 'boolean' ? raw.showPredictions : base.showPredictions;

  const maintenanceMode =
    typeof raw.maintenanceMode === 'boolean' ? raw.maintenanceMode : base.maintenanceMode;

  const announcement =
    typeof raw.announcement === 'string'
      ? raw.announcement.trim().slice(0, 300)
      : base.announcement;

  return {
    platformName,
    minDeposit,
    maxDeposit,
    minBet,
    maxBet,
    minDepositForWithdraw,
    showPredictions,
    crashNextPoint,
    appleRigMode,
    maintenanceMode,
    announcement,
  };
}

function broadcastSettings(): void {
  const payload = `data: ${JSON.stringify({ settings: authoritativeSettings })}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(payload);
    } catch {
      sseClients.delete(client);
    }
  }
}

async function createServer(): Promise<void> {
  const app = express();
  const httpServer = http.createServer(app);
  httpServer.requestTimeout = 15000;
  httpServer.headersTimeout = 10000;

  app.disable('x-powered-by');
  app.set('trust proxy', true);
  app.use(express.json({ limit: '128kb' }));

  // Global security headers & API rate guard
  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    if (req.path.startsWith('/api/')) {
      res.setHeader('Cache-Control', 'no-store');
      if (req.path !== '/api/platform/stream') {
        const ip = getClientIp(req);
        const now = Date.now();
        const entry = apiRateMap.get(ip);
        if (!entry || now > entry.resetAt) {
          apiRateMap.set(ip, { count: 1, resetAt: now + 60_000 });
        } else {
          entry.count += 1;
          if (entry.count > MAX_API_PER_MINUTE) {
            res.status(429).json({ error: 'Too many requests' });
            return;
          }
        }
      }
    }
    next();
  });

  // Public read-only platform config & live stream
  app.get('/api/platform/config', (_req: Request, res: Response) => {
    res.json({
      settings: authoritativeSettings,
      paymentMethods: LOCKED_PAYMENT_METHODS.map((m) => ({
        ...m,
        min_deposit: authoritativeSettings.minDeposit,
      })),
    });
  });

  app.get('/api/platform/stream', (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    res.write(`data: ${JSON.stringify({ settings: authoritativeSettings })}\n\n`);
    sseClients.add(res);

    const keepAlive = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(keepAlive);
        sseClients.delete(res);
      }
    }, 25000);

    req.on('close', () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
    });
  });

  app.get('/api/player/ban-check', (req: Request, res: Response) => {
    const account = typeof req.query.account === 'string' ? req.query.account.trim() : '';
    const seal = typeof req.query.seal === 'string' ? req.query.seal.trim() : '';
    const isBanned =
      Boolean(account) && (bannedAccounts.has(account) || verifyBanSeal(account, seal));
    res.json({ banned: isBanned });
  });

  // Consume single-use scheduled Crash point after round starts
  app.post('/api/platform/consume-crash-target', (_req: Request, res: Response) => {
    if (authoritativeSettings.crashNextPoint !== null) {
      authoritativeSettings = {
        ...authoritativeSettings,
        crashNextPoint: null,
      };
      broadcastSettings();
    }
    res.json({ ok: true });
  });

  // Admin auth status
  app.get('/api/admin/status', (_req: Request, res: Response) => {
    const envPass = getEnvPasscode();
    const mode = envPass
      ? 'env'
      : claimedAdminCredential
        ? 'claimed'
        : 'unclaimed';
    res.json({ configured: mode !== 'unclaimed', mode });
  });

  // First-run admin password claim (only active when ADMIN_PASSCODE env is unset and no hash claimed yet)
  app.post('/api/admin/bootstrap', (req: Request, res: Response) => {
    const ip = getClientIp(req);
    if (isRateLimited(ip)) {
      res.status(429).json({ error: 'محاولات كثيرة، حاول لاحقاً' });
      return;
    }

    if (getEnvPasscode() || claimedAdminCredential) {
      res.status(409).json({ error: 'تم تأمين كلمة مرور الإدارة مسبقاً' });
      return;
    }

    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (password.length < 8 || password.length > 128) {
      res.status(400).json({ error: 'كلمة المرور يجب أن تكون 8 أحرف على الأقل' });
      return;
    }

    const salt = crypto.randomBytes(16).toString('hex');
    const hashHex = hashWithScrypt(password, salt);
    claimedAdminCredential = { salt, hashHex };
    clearFailedAttempts(ip);

    const token = issueAdminToken();
    res.status(201).json({ token, mode: 'claimed' });
  });

  // Admin sign-in
  app.post('/api/admin/login', (req: Request, res: Response) => {
    const ip = getClientIp(req);
    if (isRateLimited(ip)) {
      res.status(429).json({ error: 'تم حظر المحاولات مؤقتاً لكثرة المحاولات الخاطئة' });
      return;
    }

    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!password) {
      res.status(400).json({ error: 'أدخل كلمة مرور الإدارة' });
      return;
    }

    const envPass = getEnvPasscode();
    let valid = false;
    if (envPass) {
      valid = verifyPasswordAgainstEnv(password, envPass);
    } else if (claimedAdminCredential) {
      valid = verifyScrypt(password, claimedAdminCredential);
    } else {
      res.status(409).json({ error: 'قم بتعيين كلمة مرور الإدارة أولاً' });
      return;
    }

    if (!valid) {
      recordFailedAttempt(ip);
      res.status(401).json({ error: 'كلمة المرور غير صحيحة' });
      return;
    }

    clearFailedAttempts(ip);
    const token = issueAdminToken();
    res.json({ token });
  });

  app.post('/api/admin/logout', (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  app.get('/api/admin/verify', requireAdminBearer, (_req: Request, res: Response) => {
    res.json({ ok: true, settings: authoritativeSettings });
  });

  // Protected admin settings update
  app.post('/api/admin/settings', verifySameOrigin, requireAdminBearer, (req: Request, res: Response) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ error: 'بيانات الإعدادات غير صالحة' });
      return;
    }
    authoritativeSettings = sanitizeSettingsPatch(
      body as Record<string, unknown>,
      authoritativeSettings
    );
    broadcastSettings();
    res.json({ ok: true, settings: authoritativeSettings });
  });

  // Protected admin player ban/unban seal endpoint
  app.post('/api/admin/players/ban', verifySameOrigin, requireAdminBearer, (req: Request, res: Response) => {
    const account = typeof req.body?.accountNumber === 'string' ? req.body.accountNumber.trim() : '';
    const banned = Boolean(req.body?.banned);
    if (!account || account.length > 32) {
      res.status(400).json({ error: 'رقم الحساب غير صالح' });
      return;
    }
    if (banned) {
      bannedAccounts.add(account);
    } else {
      bannedAccounts.delete(account);
    }
    res.json({ ok: true, banned, banSeal: computeBanSeal(account, banned) });
  });

  // Serve standalone Admin Dashboard (protected by in-app Bearer auth gate)
  const dashboardDir = path.resolve(__dirname, 'dashboard');
  const distDashboardDir = path.resolve(__dirname, 'dist', 'dashboard');
  const activeDashboardDir =
    IS_PROD && fs.existsSync(distDashboardDir) ? distDashboardDir : dashboardDir;

  app.use('/dashboard', express.static(activeDashboardDir, { index: 'index.html' }));
  app.get('/dashboard', (_req: Request, res: Response) => {
    res.sendFile(path.join(activeDashboardDir, 'index.html'));
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        ws: { server: httpServer },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (req: Request, res: Response, next: NextFunction) => {
      if (req.path.startsWith('/api/') || req.path.startsWith('/dashboard')) {
        next();
        return;
      }
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
}

void createServer();
