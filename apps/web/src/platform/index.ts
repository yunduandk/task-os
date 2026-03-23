// Platform abstraction layer for Task OS
// Detects runtime environment and provides platform-specific implementations
import { isDesktopLikeRuntime } from './desktopConfig';

export interface Platform {
  /** Is this running as a desktop app (Tauri)? */
  isDesktop(): boolean;

  /** Get the API base URL */
  getApiBase(): string;

  /** Store auth token */
  setToken(token: string): Promise<void>;

  /** Retrieve auth token */
  getToken(): Promise<string | null>;

  /** Clear auth token */
  clearToken(): Promise<void>;

  /** Send a native notification; returns whether a native/system notification was sent */
  notify(title: string, body: string, opts?: { sound?: boolean }): Promise<boolean>;

  /** Ensure notification permission is requested/available */
  requestNotificationPermission(): Promise<'granted' | 'denied' | 'default' | 'unsupported'>;

  /** Open the OS notification settings for this app when supported */
  openNotificationSettings(): Promise<void>;
}

/** Runtime detection: Tauri injects window.__TAURI__ */
export function isTauri(): boolean {
  if (typeof window === 'undefined') return false;
  const hasTauriGlobal = '__TAURI__' in window || '__TAURI_INTERNALS__' in window;
  const tauriRuntimeHost = isDesktopLikeRuntime();
  return hasTauriGlobal || tauriRuntimeHost;
}

let _platform: Platform | null = null;

/** Get the platform singleton (lazy-loaded) */
export async function getPlatform(): Promise<Platform> {
  if (_platform) return _platform;

  if (isTauri()) {
    const { TauriPlatform } = await import('./tauri');
    _platform = new TauriPlatform();
  } else {
    const { WebPlatform } = await import('./web');
    _platform = new WebPlatform();
  }
  return _platform;
}

/** Synchronous platform check (available immediately) */
export function isDesktop(): boolean {
  return isTauri();
}
