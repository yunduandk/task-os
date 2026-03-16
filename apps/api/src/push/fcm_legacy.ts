import type { PushProvider, PushSendResult, PushDevice, PushMessage } from './provider.js';

export function createFcmLegacyPushProvider(opts: { serverKey: string }): PushProvider {
  const serverKey = opts.serverKey.trim();
  return {
    name: 'fcm',
    async send(device: PushDevice, msg: PushMessage): Promise<PushSendResult> {
      try {
        const res = await fetch('https://fcm.googleapis.com/fcm/send', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `key=${serverKey}`
          },
          body: JSON.stringify({
            to: device.token,
            notification: { title: msg.title, body: msg.body },
            data: msg.data ?? {},
            // Mute iOS sound by default; client can opt-in later.
            android: { priority: 'high' }
          })
        });
        const text = await res.text();
        if (!res.ok) return { ok: false, error: `FCM HTTP ${res.status}: ${text}` };
        return { ok: true };
      } catch (e: any) {
        return { ok: false, error: String(e?.message ?? e) };
      }
    }
  };
}

