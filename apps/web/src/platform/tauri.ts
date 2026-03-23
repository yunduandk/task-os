// Tauri platform implementation

import type { Platform } from './index';
import { DESKTOP_API_BASE } from './desktopConfig';
import { invoke } from '@tauri-apps/api/core';

let storeInstance: any = null;

async function getStore() {
  if (storeInstance) return storeInstance;
  const { load } = await import('@tauri-apps/plugin-store');
  storeInstance = await load('settings.json', { autoSave: true } as any);
  return storeInstance;
}

export class TauriPlatform implements Platform {
  isDesktop(): boolean {
    return true;
  }

  getApiBase(): string {
    return DESKTOP_API_BASE;
  }

  async setToken(token: string): Promise<void> {
    const store = await getStore();
    await store.set('auth_token', token);
  }

  async getToken(): Promise<string | null> {
    try {
      const store = await getStore();
      return (await store.get('auth_token')) as string | null;
    } catch {
      return null;
    }
  }

  async clearToken(): Promise<void> {
    try {
      const store = await getStore();
      await store.delete('auth_token');
      await store.delete('task_os_token');
      await store.delete('token');
      if (typeof store.save === 'function') {
        await store.save();
      }
    } catch {
      // ignore
    }
  }

  async notify(title: string, body: string, opts?: { sound?: boolean }): Promise<boolean> {
    try {
      await invoke('desktop_notification', {
        request: {
          title,
          body,
          sound: opts?.sound ? 'Ping' : null
        }
      });
      return true;
    } catch {
      // ignore and fall through to web notification
    }

    if ('Notification' in window) {
      try {
        if (Notification.permission === 'granted') {
          new Notification(title, { body });
          return true;
        }
      } catch {
        // ignore
      }
    }
    return false;
  }

  async requestNotificationPermission(): Promise<'granted' | 'denied' | 'default' | 'unsupported'> {
    try {
      const permission = await invoke<string>('request_notification_permission');
      if (permission === 'granted') return 'granted';
      if (permission === 'denied') return 'denied';
      if (permission === 'unsupported') return 'unsupported';
      return 'default';
    } catch {
      return 'unsupported';
    }
  }

  async openNotificationSettings(): Promise<void> {
    try {
      await invoke('open_notification_settings');
    } catch {
      // ignore
    }
  }
}
