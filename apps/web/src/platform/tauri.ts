// Tauri platform implementation

import type { Platform } from './index';
import { DESKTOP_API_BASE } from './desktopConfig';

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

  async notify(title: string, body: string): Promise<void> {
    try {
      const { sendNotification, isPermissionGranted, requestPermission } =
        await import('@tauri-apps/plugin-notification');

      let granted = await isPermissionGranted();
      if (!granted) {
        const permission = await requestPermission();
        granted = permission === 'granted';
      }
      if (granted) {
        sendNotification({ title, body });
      }
    } catch {
      // fallback to web notification
      if ('Notification' in window) {
        new Notification(title, { body });
      }
    }
  }
}
