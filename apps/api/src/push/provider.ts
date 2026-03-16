export type PushMessage = {
  title: string;
  body: string;
  data?: Record<string, string>;
};

export type PushSendResult = { ok: true } | { ok: false; error: string };

export type PushDevice = {
  id: string;
  workspaceId: string;
  userId: string | null;
  provider: string;
  platform: string;
  token: string;
  label: string | null;
};

export interface PushProvider {
  name: string;
  send(device: PushDevice, msg: PushMessage): Promise<PushSendResult>;
}

