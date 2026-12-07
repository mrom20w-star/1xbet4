// Runtime anti-tamper & inspection guard for the player platform

let initialized = false;

export function initAntiTamper(): void {
  if (initialized || typeof window === 'undefined' || typeof document === 'undefined') {
    return;
  }
  initialized = true;

  // Block context menu outside form inputs
  document.addEventListener(
    'contextmenu',
    (e) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      e.preventDefault();
    },
    { passive: false }
  );

  // Block common DevTools & source-view shortcuts
  document.addEventListener(
    'keydown',
    (e) => {
      const key = e.key.toUpperCase();
      const isCtrlOrMeta = e.ctrlKey || e.metaKey;

      if (key === 'F12') {
        e.preventDefault();
        return;
      }
      if (isCtrlOrMeta && e.shiftKey && (key === 'I' || key === 'J' || key === 'C' || key === 'K')) {
        e.preventDefault();
        return;
      }
      if (e.metaKey && e.altKey && (key === 'I' || key === 'J' || key === 'C' || key === 'U')) {
        e.preventDefault();
        return;
      }
      if (isCtrlOrMeta && (key === 'U' || key === 'S' || key === 'P')) {
        e.preventDefault();
      }
    },
    { passive: false }
  );

  // Block accidental drag-save of images/assets
  document.addEventListener(
    'dragstart',
    (e) => {
      const target = e.target as HTMLElement | null;
      if (target?.tagName === 'IMG' || target?.tagName === 'SVG') {
        e.preventDefault();
      }
    },
    { passive: false }
  );

  // Neutralize React DevTools inspection hook if present
  try {
    const win = window as unknown as Record<string, unknown>;
    const hook = win.__REACT_DEVTOOLS_GLOBAL_HOOK__ as
      | { inject?: unknown; onCommitFiberRoot?: unknown }
      | undefined;
    if (hook && typeof hook === 'object') {
      hook.inject = () => {};
      hook.onCommitFiberRoot = () => {};
    }
  } catch {
    // Ignore read-only hooks
  }

  // Silence verbose console output in production builds
  if (import.meta.env.PROD) {
    const noop = () => {};
    try {
      console.log = noop;
      console.info = noop;
      console.debug = noop;
      console.warn = noop;
      console.table = noop;
    } catch {
      // Ignore frozen console
    }
  }
}
