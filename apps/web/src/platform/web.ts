// Web platform implementation (existing behavior)

import type { Platform } from './index';

export class WebPlatform implements Platform {
  isDesktop(): boolean {
    return false;
  }

  getApiBase(): string {
    const pageProtocol = globalThis.location?.protocol ?? '';
    const pageHost = globalThis.location?.hostname ?? 'localhost';
    if (pageProtocol === 'tauri:' || pageHost === 'tauri.localhost') {
      return 'http://139.155.55.42/api';
    }

    const envBase = (import.meta as any).env?.VITE_API_BASE;
    if (envBase) return envBase;

    const isLocalhost = pageHost === 'localhost' || pageHost === '127.0.0.1';

    if (!isLocalhost) {
      return '/api';
    }

    return `http://${pageHost}:8787`;
  }

  async setToken(_token: string): Promise<void> {
    // Web uses HttpOnly cookies — no explicit token storage needed
  }

  async getToken(): Promise<string | null> {
    // Web relies on cookies; no Bearer token needed
    return null;
  }

  async clearToken(): Promise<void> {
    localStorage.removeItem('task_os_token');
  }

  async notify(title: string, body: string, _opts?: { sound?: boolean }): Promise<boolean> {
    if ('Notification' in window && Notification.permission === 'granted') {
      new Notification(title, { body });
      return true;
    } else if ('Notification' in window && Notification.permission !== 'denied') {
      const permission = await Notification.requestPermission();
      if (permission === 'granted') {
        new Notification(title, { body });
        return true;
      }
    }
    return false;
  }

  async requestNotificationPermission(): Promise<'granted' | 'denied' | 'default' | 'unsupported'> {
    if (!('Notification' in window)) return 'unsupported';
    if (Notification.permission === 'granted') return 'granted';
    if (Notification.permission === 'denied') return 'denied';
    const permission = await Notification.requestPermission();
    if (permission === 'granted') return 'granted';
    if (permission === 'denied') return 'denied';
    return 'default';
  }

  async openNotificationSettings(): Promise<void> {
    return;
  }
}
