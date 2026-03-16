import type { PushProvider } from './provider.js';
import { createDevPushProvider } from './dev.js';
import { createFcmLegacyPushProvider } from './fcm_legacy.js';
import { createApnsPushProvider } from './apns.js';

export function createPushProviderFromEnv(): PushProvider {
  const mode = String(process.env.TASK_OS_PUSH_PROVIDER ?? 'dev').trim().toLowerCase();
  if (mode === 'fcm') {
    const key = String(process.env.FCM_SERVER_KEY ?? '').trim();
    if (!key) {
      // Fall back to dev so local/dev still works end-to-end.
      return createDevPushProvider();
    }
    return createFcmLegacyPushProvider({ serverKey: key });
  }

  if (mode === 'apns') {
    const teamId = String(process.env.APNS_TEAM_ID ?? '').trim();
    const keyId = String(process.env.APNS_KEY_ID ?? '').trim();
    const topic = String(process.env.APNS_TOPIC ?? '').trim();
    const privateKeyPem = String(process.env.APNS_PRIVATE_KEY ?? '').trim();
    const sandbox = String(process.env.APNS_SANDBOX ?? '').trim() === '1';
    if (teamId && keyId && topic && privateKeyPem) {
      return createApnsPushProvider({ teamId, keyId, topic, privateKeyPem, sandbox });
    }
    return createDevPushProvider();
  }

  return createDevPushProvider();
}
