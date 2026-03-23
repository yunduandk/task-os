export const DESKTOP_API_IP = '139.155.55.42';
export const DESKTOP_API_HOST = 'task.aipr.online';
export const DESKTOP_API_BASE = `http://${DESKTOP_API_IP}/api`;
export const DESKTOP_EVENTS_BASE = `https://${DESKTOP_API_HOST}`;

export function isDesktopLikeRuntime(): boolean {
  const pageProtocol = globalThis.location?.protocol ?? '';
  const pageHost = globalThis.location?.hostname ?? '';
  return pageProtocol === 'tauri:' || pageHost === 'tauri.localhost';
}
