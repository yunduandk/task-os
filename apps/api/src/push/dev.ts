import type { PushProvider, PushSendResult, PushDevice, PushMessage } from './provider.js';

export function createDevPushProvider(): PushProvider {
  return {
    name: 'dev',
    async send(_device: PushDevice, _msg: PushMessage): Promise<PushSendResult> {
      // "dev" provider: treat as delivered. The server records a push_delivery row.
      // This keeps the pipeline end-to-end testable without real APNs/FCM credentials.
      return { ok: true };
    }
  };
}

