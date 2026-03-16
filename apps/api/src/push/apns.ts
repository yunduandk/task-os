import http2 from 'node:http2';
import crypto from 'node:crypto';

import type { PushProvider, PushSendResult, PushDevice, PushMessage } from './provider.js';

function b64url(buf: Buffer) {
  return buf
    .toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}

function signJwtEs256(opts: { teamId: string; keyId: string; privateKeyPem: string; iatSec: number }) {
  const header = b64url(Buffer.from(JSON.stringify({ alg: 'ES256', kid: opts.keyId, typ: 'JWT' })));
  const payload = b64url(Buffer.from(JSON.stringify({ iss: opts.teamId, iat: opts.iatSec })));
  const input = `${header}.${payload}`;

  const sign = crypto.createSign('SHA256');
  sign.update(input);
  sign.end();

  const sig = sign.sign({ key: opts.privateKeyPem, dsaEncoding: 'ieee-p1363' });
  return `${input}.${b64url(Buffer.from(sig))}`;
}

export function createApnsPushProvider(opts: {
  teamId: string;
  keyId: string;
  topic: string; // bundle id
  privateKeyPem: string; // p8 content
  sandbox?: boolean;
}): PushProvider {
  const endpoint = opts.sandbox ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';

  return {
    name: 'apns',
    async send(device: PushDevice, msg: PushMessage): Promise<PushSendResult> {
      const iat = Math.floor(Date.now() / 1000);
      const jwt = signJwtEs256({
        teamId: opts.teamId,
        keyId: opts.keyId,
        privateKeyPem: opts.privateKeyPem,
        iatSec: iat
      });

      const client = http2.connect(endpoint);
      try {
        const body = JSON.stringify({
          aps: {
            alert: { title: msg.title, body: msg.body },
            sound: 'default'
          },
          data: msg.data ?? {}
        });

        const req = client.request({
          ':method': 'POST',
          ':path': `/3/device/${device.token}`,
          authorization: `bearer ${jwt}`,
          'apns-topic': opts.topic,
          'apns-push-type': 'alert',
          'apns-priority': '10',
          'content-type': 'application/json'
        });

        const chunks: Buffer[] = [];
        let status = 0;
        req.on('response', (headers) => {
          status = Number(headers[':status'] ?? 0);
        });

        req.on('data', (c) => chunks.push(Buffer.from(c)));

        const done = new Promise<PushSendResult>((resolve) => {
          req.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf-8');
            if (status >= 200 && status < 300) {
              resolve({ ok: true });
              return;
            }
            resolve({ ok: false, error: `APNs HTTP ${status}: ${text}` });
          });
          req.on('error', (e) => resolve({ ok: false, error: String((e as any)?.message ?? e) }));
        });

        req.end(body);
        return await done;
      } finally {
        try {
          client.close();
        } catch {
          // ignore
        }
      }
    }
  };
}

