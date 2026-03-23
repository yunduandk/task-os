import { isDesktop } from '../platform';
import { invoke } from '@tauri-apps/api/core';
import { DESKTOP_API_BASE, DESKTOP_API_HOST, DESKTOP_EVENTS_BASE, isDesktopLikeRuntime } from '../platform/desktopConfig';

// MOCK mode for testing without backend
const MOCK_AUTH = import.meta.env.VITE_MOCK_AUTH === 'true' || false;
export type ApiError = {
  error: {
    code: string;
    message: string;
    details?: unknown;
    request_id?: string;
  };
};

function toApiError(err: unknown, fallbackMessage: string): ApiError {
  const anyErr = err as any;
  if (anyErr?.error?.message) return anyErr as ApiError;

  if (typeof err === 'string') {
    return { error: { code: 'CLIENT_ERROR', message: err } };
  }
  if (err instanceof Error) {
    return { error: { code: 'CLIENT_ERROR', message: err.message || fallbackMessage } };
  }
  return { error: { code: 'CLIENT_ERROR', message: fallbackMessage, details: err } };
}

const ZERO_WIDTH_OR_BOM_RE = /[\u200B-\u200D\uFEFF]/g;

function normalizeCredentialText(value: string): string {
  return value.normalize('NFKC').replace(ZERO_WIDTH_OR_BOM_RE, '');
}

function normalizeEmailValue(email: string): string {
  return normalizeCredentialText(email).trim().toLowerCase();
}

function buildPasswordCandidates(rawPassword: string): string[] {
  const normalized = normalizeCredentialText(rawPassword);
  const trimmed = normalized.trim();
  return [...new Set([rawPassword, normalized, trimmed])];
}

// --- Platform-aware API base ---

export function getApiBase() {
  const pageHost = globalThis.location?.hostname ?? 'localhost';
  const desktopLikeRuntime = isDesktopLikeRuntime();

  // Desktop: connect to cloud API directly
  if (isDesktop() || desktopLikeRuntime) {
    // Use pinned server IP for desktop to avoid local DNS pollution.
    return DESKTOP_API_BASE;
  }

  const envBase = (import.meta as any).env?.VITE_API_BASE;
  if (envBase) return envBase;

  // Web: use nginx proxy in production, direct in dev
  const isLocalhost = pageHost === 'localhost' || pageHost === '127.0.0.1';

  if (!isLocalhost) {
    return '/api';
  }

  return `http://${pageHost}:8787`;
}

// --- Token storage (desktop uses Tauri Store, web uses localStorage as fallback) ---

// In-memory cache for desktop token (loaded async from Tauri Store on init)
let _desktopToken: string | null = null;
let _tokenLoaded = false;

/** Load token from Tauri Store into memory (call once at startup) */
export async function loadDesktopToken(): Promise<void> {
  if (!isDesktop()) return;
  try {
    const { getPlatform } = await import('../platform');
    const platform = await getPlatform();
    _desktopToken = await platform.getToken();
    _tokenLoaded = true;
  } catch {
    _tokenLoaded = true;
  }
}

/** Save token for desktop (Tauri Store) */
export async function saveDesktopToken(token: string): Promise<void> {
  _desktopToken = token;
  if (isDesktop()) {
    try {
      const { getPlatform } = await import('../platform');
      const platform = await getPlatform();
      await platform.setToken(token);
    } catch {
      // fallback: keep in memory
    }
  }
}

/** Clear desktop token */
export async function clearDesktopToken(): Promise<void> {
  _desktopToken = null;
  if (isDesktop()) {
    try {
      const { getPlatform } = await import('../platform');
      const platform = await getPlatform();
      await platform.clearToken();
    } catch {
      // ignore
    }
  }
}

// Legacy localStorage token support (for migration and fallback)
export function getToken() {
  if (isDesktop()) return _desktopToken ?? '';
  return localStorage.getItem('task_os_token') ?? '';
}

export function setToken(token: string) {
  if (isDesktop()) {
    saveDesktopToken(token);
    return;
  }
  localStorage.setItem('task_os_token', token);
}

export function clearToken() {
  if (isDesktop()) {
    clearDesktopToken();
    return;
  }
  localStorage.removeItem('task_os_token');
}

// Desktop: use Tauri backend to proxy HTTP requests (supports system proxy)
async function desktopHttpRequest(method: string, url: string, headers: Record<string, string>, body?: unknown) {
  const finalHeaders: Record<string, string> = { ...headers };
  if (url.startsWith('http://139.155.55.42/') && !finalHeaders.host && !finalHeaders.Host) {
    // Keep virtual host routing stable when using pinned IP.
    finalHeaders.host = DESKTOP_API_HOST;
  }

  let result: {
    status: number;
    headers: Record<string, string>;
    body: unknown;
  };

  try {
    result = await invoke('http_request', {
      request: {
        method,
        url,
        headers: finalHeaders,
        body: body ?? undefined,
      }
    });
  } catch (err) {
    throw toApiError(err, '网络请求失败，请检查服务器地址或代理设置');
  }

  if (result.status < 200 || result.status >= 300) {
    const anyBody = result.body as any;
    if (anyBody?.error?.message) {
      throw anyBody as ApiError;
    }
    throw {
      error: {
        code: `HTTP_${result.status}`,
        message: typeof anyBody === 'string' ? anyBody : `Request failed with status ${result.status}`,
        details: anyBody
      }
    } as ApiError;
  }
  return result.body;
}

// Auth API — desktop uses Bearer tokens, web uses HttpOnly cookies
export const auth = {
  /** 使用邮箱和密码登录 */
  loginWithPassword: async (email: string, password: string) => {
    // MOCK mode for testing
    if (MOCK_AUTH) {
      await new Promise(r => setTimeout(r, 500)); // Simulate network
      const mockToken = 'mock_token_' + Date.now();
      if (isDesktop()) {
        await saveDesktopToken(mockToken);
      }
      return {
        ok: true,
        user: { id: 'mock-user-id', email, displayName: email.split('@')[0] },
        workspace: { id: 'mock-ws-id', name: 'My Workspace' },
        token: mockToken
      };
    }

    const base = getApiBase();
    const url = `${base}/auth/login`;
    const normalizedEmail = normalizeEmailValue(email);
    const passwordCandidates = buildPasswordCandidates(password);
    let lastUnauthorized: ApiError | null = null;

    for (let i = 0; i < passwordCandidates.length; i += 1) {
      const body: any = { email: normalizedEmail, password: passwordCandidates[i] };

      // Desktop: request token in response body
      if (isDesktop()) body.return_token = true;

      try {
        let json: any;
        if (isDesktop()) {
          json = await desktopHttpRequest('POST', url, { 'content-type': 'application/json' }, body);
          if (json?.token) {
            await saveDesktopToken(json.token);
          }
        } else {
          const res = await fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
            credentials: 'include' as RequestCredentials
          });
          json = await res.json();
          if (!res.ok) throw json as ApiError;
        }

        return json as {
          ok: boolean;
          user: { id: string; email: string; displayName: string };
          workspace: { id: string; name: string };
          token?: string;
        };
      } catch (err) {
        const apiErr = toApiError(err, '登录失败，请检查邮箱和密码');
        if (apiErr.error?.code === 'UNAUTHORIZED' && i < passwordCandidates.length - 1) {
          lastUnauthorized = apiErr;
          continue;
        }
        throw apiErr;
      }
    }

    throw (lastUnauthorized ?? { error: { code: 'UNAUTHORIZED', message: 'Invalid email or password' } });
  },

  /** 注册新账号 */
  register: async (email: string, password: string, displayName: string) => {
    // MOCK mode for testing
    if (MOCK_AUTH) {
      await new Promise(r => setTimeout(r, 800)); // Simulate network
      return {
        ok: true,
        message: '注册成功！欢迎邮件已发送（MOCK模式）',
        user: { id: 'mock-user-id', email, displayName }
      };
    }

    const base = getApiBase();
    const url = `${base}/auth/register`;
    const body: any = { email: normalizeEmailValue(email), password, displayName: displayName.trim() };
    let json: any;

    if (isDesktop()) {
      // Desktop uses bearer token auth; ask API to return token directly.
      body.return_token = true;
      json = await desktopHttpRequest('POST', url, { 'content-type': 'application/json' }, body);
      if (json?.token) {
        await saveDesktopToken(json.token);
      }
    } else {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        credentials: 'include' as RequestCredentials
      });
      json = await res.json();
      if (!res.ok) throw json as ApiError;
    }

    return json as { ok: boolean; message?: string; token?: string; user: { id: string; email: string; displayName: string } };
  },

  logout: async () => {
    const base = getApiBase();

    if (isDesktop()) {
      await clearDesktopToken();
      return { ok: true };
    }

    const res = await fetch(`${base}/auth/logout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      credentials: 'include'
    });
    clearToken();
    return res.json();
  },

  me: async () => {
    const base = getApiBase();

    if (isDesktop()) {
      const token = _desktopToken;
      if (!token) return null;
      try {
        const json = await desktopHttpRequest('GET', `${base}/auth/me`, { 'authorization': `Bearer ${token}` });
        return json as { actor: any } | null;
      } catch {
        return null;
      }
    }

    const res = await fetch(`${base}/auth/me`, { credentials: 'include' });
    if (!res.ok) return null;
    return res.json() as Promise<{ actor: any } | null>;
  },

  // Legacy methods for backward compatibility
  login: async (token: string) => {
    const base = getApiBase();

    if (isDesktop()) {
      await saveDesktopToken(token);
      const json = await desktopHttpRequest('GET', `${base}/auth/me`, { 'authorization': `Bearer ${token}` });
      return json as { actor: { workspaceId: string; actorType: string; actorId: string; scopes: string[] } };
    }

    const res = await fetch(`${base}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
      credentials: 'include'
    });
    const json = await res.json();
    if (!res.ok) throw json as ApiError;
    clearToken();
    return json as { actor: { workspaceId: string; actorType: string; actorId: string; scopes: string[] } };
  },
};

async function apiFetch(path: string, init?: RequestInit) {
  const base = getApiBase();
  const url = `${base}${path}`;

  const headers: Record<string, string> = {};
  if (init?.headers) {
    const source = new Headers(init.headers);
    source.forEach((value, key) => {
      headers[key] = value;
    });
  }
  headers['content-type'] = 'application/json';

  if (isDesktop()) {
    // Desktop: always use Bearer token
    const token = _desktopToken;
    if (token) headers['authorization'] = `Bearer ${token}`;

    // Use Tauri backend proxy for desktop (supports system proxy like Clash)
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    return await desktopHttpRequest(init?.method ?? 'GET', url, headers, body);
  } else {
    // Web: cookie-based auth only. Avoid stale localStorage tokens causing 401.
    const res = await fetch(url, {
      ...init,
      headers,
      credentials: 'include' as RequestCredentials
    });
    const text = await res.text();
    const json = text ? JSON.parse(text) : null;

    if (!res.ok) {
      throw json as ApiError;
    }
    return json;
  }
}

export const api = {
  health: () => apiFetch('/health'),

  me: () => apiFetch('/me') as Promise<{ actor: { workspaceId: string; actorType: string; actorId: string; scopes: string[]; role?: 'boss' | 'employee' } }>,

  // Workspace Management
  workspaces: () => apiFetch('/workspaces') as Promise<{ workspaces: Array<{ id: string; name: string; role: 'boss' | 'employee'; isPersonal?: boolean; createdAt: string }> }>,
  listsForCreate: () => apiFetch('/lists/create-options') as Promise<{ lists: any[] }>,

  createWorkspace: (name: string, founderFeishuOpenId: string) =>
    apiFetch('/workspaces', {
      method: 'POST',
      body: JSON.stringify({ name, founderFeishuOpenId })
    }) as Promise<{ workspace: { id: string; name: string; createdAt: string } }>,

  switchWorkspace: async (workspaceId: string) => {
    const body: any = {};
    if (isDesktop()) body.return_token = true;
    const response = await apiFetch(`/workspaces/${encodeURIComponent(workspaceId)}/switch`, {
      method: 'POST',
      body: JSON.stringify(body)
    }) as {
      ok: boolean;
      actor: { workspaceId: string; actorType: string; actorId: string; scopes: string[]; role?: 'boss' | 'employee' };
      workspace: { id: string; name: string };
      token?: string;
    };
    if (response.token) {
      await saveDesktopToken(response.token);
    }
    return response;
  },

  leaveWorkspace: (workspaceId: string) =>
    apiFetch(`/workspaces/${encodeURIComponent(workspaceId)}/leave`, { method: 'POST', body: JSON.stringify({}) }) as Promise<{ success: boolean }>,

  // Workspace Members
  workspaceMembers: (limit?: number) => {
    const q = new URLSearchParams();
    if (typeof limit === 'number') q.set('limit', String(limit));
    const qs = q.toString();
    return apiFetch(`/workspace/members${qs ? `?${qs}` : ''}`) as Promise<{ members: any[] }>;
  },

  // Invitations
  inviteMember: (workspaceId: string, email: string, displayName: string | undefined, feishuOpenId: string, role: 'boss' | 'employee') =>
    apiFetch(`/workspaces/${encodeURIComponent(workspaceId)}/invite`, {
      method: 'POST',
      body: JSON.stringify({ email, displayName, feishuOpenId, role })
    }) as Promise<{ invitation: { id: string; email: string; displayName: string | null; feishuOpenId: string; role: string; expiresAt: string } }>,

  workspaceInvitations: (workspaceId: string) =>
    apiFetch(`/workspaces/${encodeURIComponent(workspaceId)}/invitations`) as Promise<{ invitations: any[] }>,

  myInvitations: () =>
    apiFetch('/me/invitations') as Promise<{ invitations: Array<{ id: string; workspace: { id: string; name: string }; displayName: string | null; role: string; feishuOpenId: string | null; inviter: { id: string; displayName: string }; createdAt: string; expiresAt: string }> }>,

  acceptInvitation: (invitationId: string) =>
    apiFetch(`/invitations/${encodeURIComponent(invitationId)}/accept`, { method: 'POST', body: JSON.stringify({}) }) as Promise<{ success: boolean; workspaceId: string }>,

  declineInvitation: (invitationId: string) =>
    apiFetch(`/invitations/${encodeURIComponent(invitationId)}/decline`, { method: 'POST', body: JSON.stringify({}) }) as Promise<{ success: boolean }>,

  mintMeToken: (scopes?: string[]) =>
    apiFetch('/me/tokens', { method: 'POST', body: JSON.stringify({ scopes: scopes ?? undefined }) }) as Promise<{
      token: string;
      token_id: string;
      scopes: string[];
    }>,
  mintCaldavToken: (scopes?: string[]) =>
    apiFetch('/me/caldav-tokens', { method: 'POST', body: JSON.stringify({ scopes: scopes ?? undefined }) }) as Promise<{
      token: string;
      token_id: string;
      scopes: string[];
    }>,

  agentPrincipals: () => apiFetch('/agent-principals') as Promise<{ agent_principals: any[] }>,
  createAgentPrincipal: (name: string) =>
    apiFetch('/agent-principals', { method: 'POST', body: JSON.stringify({ name }) }) as Promise<{ agent_principal: any }>,
  mintAgentToken: (agentPrincipalId: string, scopes?: string[]) =>
    apiFetch(`/agent-principals/${encodeURIComponent(agentPrincipalId)}/tokens`, {
      method: 'POST',
      body: JSON.stringify({ scopes: scopes ?? undefined })
    }) as Promise<{ token: string; token_id: string; scopes: string[]; agent_principal_id: string }>,

  lists: () => apiFetch('/lists') as Promise<{ lists: any[] }>,
  listMembers: (listId: string) =>
    apiFetch(`/lists/${encodeURIComponent(listId)}/members`) as Promise<{ members: Array<{ user: any; role: string; createdAt: string }> }>,
  updateListAccess: (listId: string, access: 'workspace' | 'restricted') =>
    apiFetch(`/lists/${encodeURIComponent(listId)}/access`, {
      method: 'PUT',
      body: JSON.stringify({ access })
    }) as Promise<{ list: any }>,
  setListMember: (listId: string, userId: string, role: 'viewer' | 'editor') =>
    apiFetch(`/lists/${encodeURIComponent(listId)}/members/${encodeURIComponent(userId)}`, {
      method: 'PUT',
      body: JSON.stringify({ role })
    }) as Promise<{ member: any }>,
  removeListMember: (listId: string, userId: string) =>
    apiFetch(`/lists/${encodeURIComponent(listId)}/members/${encodeURIComponent(userId)}`, {
      method: 'DELETE'
    }) as Promise<{ ok: boolean }>,
  tasks: (params?: {
    list_id?: string | null;
    status?: 'todo' | 'doing' | 'done' | 'canceled' | 'draft';
    include_deleted?: boolean;
    only_deleted?: boolean;
    due_from?: string;
    due_to?: string;
    q?: string;
    limit?: number;
  }) => {
    const q = new URLSearchParams();
    if (params?.list_id) q.set('list_id', params.list_id);
    if (params?.status) q.set('status', params.status);
    if (params?.include_deleted) q.set('include_deleted', 'true');
    if (params?.only_deleted) q.set('only_deleted', 'true');
    if (params?.due_from) q.set('due_from', params.due_from);
    if (params?.due_to) q.set('due_to', params.due_to);
    if (params?.q) q.set('q', params.q);
    if (typeof params?.limit === 'number') q.set('limit', String(params.limit));
    const qs = q.toString();
    return apiFetch(`/tasks${qs ? `?${qs}` : ''}`) as Promise<{
      tasks: any[];
      next_cursor: string | null;
    }>;
  },

  task: (id: string) => apiFetch(`/tasks/${encodeURIComponent(id)}`) as Promise<{ task: any }>,
  taskWatchers: (taskId: string) =>
    apiFetch(`/tasks/${encodeURIComponent(taskId)}/watchers`) as Promise<{ watchers: Array<{ user: any; createdAt: string }> }>,
  taskComments: (taskId: string, params?: { include_deleted?: boolean; limit?: number }) => {
    const q = new URLSearchParams();
    if (params?.include_deleted) q.set('include_deleted', 'true');
    if (typeof params?.limit === 'number') q.set('limit', String(params.limit));
    const qs = q.toString();
    return apiFetch(`/tasks/${encodeURIComponent(taskId)}/comments${qs ? `?${qs}` : ''}`) as Promise<{ comments: any[] }>;
  },
  taskDependencies: (taskId: string) =>
    apiFetch(`/tasks/${encodeURIComponent(taskId)}/dependencies`) as Promise<{ blocked_by: any[]; blocks: any[]; is_blocked: boolean }>,

  propose: (body: {
    idempotency_key: string;
    dry_run?: boolean;
    agent_run_id?: string;
    operations: any[];
  }) =>
    apiFetch('/changesets:propose', {
      method: 'POST',
      body: JSON.stringify(body)
    }) as Promise<{ changeset: any }>,

  apply: (changesetId: string) =>
    apiFetch(`/changesets/${encodeURIComponent(changesetId)}/apply`, {
      method: 'POST',
      body: JSON.stringify({})
    }) as Promise<{ changeset: any; applied: boolean }>,

  approvals: (decision?: 'pending' | 'approved' | 'rejected') =>
    apiFetch(`/approvals${decision ? `?decision=${decision}` : ''}`) as Promise<{ approvals: any[] }>,

  approve: (approvalId: string, reason?: string) =>
    apiFetch(`/approvals/${encodeURIComponent(approvalId)}/approve`, {
      method: 'POST',
      body: JSON.stringify({ reason: reason ?? '' })
    }) as Promise<{ approval: any }>,

  reject: (approvalId: string, reason?: string) =>
    apiFetch(`/approvals/${encodeURIComponent(approvalId)}/reject`, {
      method: 'POST',
      body: JSON.stringify({ reason: reason ?? '' })
    }) as Promise<{ approval: any }>,

  search: (q: string) =>
    apiFetch(`/search?q=${encodeURIComponent(q)}`) as Promise<{
      tasks: any[];
      lists: any[];
      approvals: any[];
      agent_runs: any[];
    }>,

  auditEvents: (params: { resource_type?: string; resource_id?: string; limit?: number }) => {
    const q = new URLSearchParams();
    if (params.resource_type) q.set('resource_type', params.resource_type);
    if (params.resource_id) q.set('resource_id', params.resource_id);
    if (params.limit) q.set('limit', String(params.limit));
    const qs = q.toString();
    return apiFetch(`/audit-events${qs ? `?${qs}` : ''}`) as Promise<{ audit_events: any[] }>;
  },

  taskInstances: (params: { from: string; to: string; list_id?: string; include_skipped?: boolean; limit?: number }) => {
    const q = new URLSearchParams();
    q.set('from', params.from);
    q.set('to', params.to);
    if (params.list_id) q.set('list_id', params.list_id);
    if (params.include_skipped) q.set('include_skipped', 'true');
    if (params.limit) q.set('limit', String(params.limit));
    return apiFetch(`/task-instances?${q.toString()}`) as Promise<{ instances: any[] }>;
  },

  taskLinks: (taskId: string, limit?: number) => {
    const q = new URLSearchParams();
    q.set('task_id', taskId);
    if (typeof limit === 'number') q.set('limit', String(limit));
    return apiFetch(`/task-links?${q.toString()}`) as Promise<{ links: any[] }>;
  },

  taskAttachments: (taskId: string, limit?: number) => {
    const q = new URLSearchParams();
    q.set('task_id', taskId);
    if (typeof limit === 'number') q.set('limit', String(limit));
    return apiFetch(`/task-attachments?${q.toString()}`) as Promise<{ attachments: any[] }>;
  },
  taskAttachmentDownloadUrl: (attachmentId: string) =>
    apiFetch(`/task-attachments/${encodeURIComponent(attachmentId)}/download-url`) as Promise<{ url: string; expires_in: number | null }>,
  attachmentS3Presign: (body: { filename?: string; content_type?: string; bytes?: number }) =>
    apiFetch('/attachments:s3-presign', { method: 'POST', body: JSON.stringify(body) }) as Promise<{ bucket: string; key: string; put_url: string; attachment_url: string; expires_in: number }>,

  timeBlocks: (params: { from: string; to: string; limit?: number }) => {
    const q = new URLSearchParams();
    q.set('from', params.from);
    q.set('to', params.to);
    if (typeof params.limit === 'number') q.set('limit', String(params.limit));
    return apiFetch(`/timeblocks?${q.toString()}`) as Promise<{ time_blocks: any[] }>;
  },

  syncFeed: (params: { cursor: number; limit?: number; types?: string[] }) => {
    const q = new URLSearchParams();
    q.set('cursor', String(params.cursor ?? 0));
    if (typeof params.limit === 'number') q.set('limit', String(params.limit));
    if (params.types?.length) q.set('types', params.types.join(','));
    return apiFetch(`/sync/feed?${q.toString()}`) as Promise<{
      events: Array<{
        id: number;
        event_type: string;
        aggregate_type: string;
        aggregate_id: string;
        payload: any;
        created_at: string;
      }>;
      next_cursor: number;
      has_more: boolean;
    }>;
  },

  syncPush: (body: { auto_apply?: boolean; entries: Array<{ idempotency_key: string; agent_run_id?: string | null; dry_run?: boolean; operations: any[] }> }) =>
    apiFetch('/sync/push', { method: 'POST', body: JSON.stringify(body) }) as Promise<{
      results: Array<{
        idempotency_key: string;
        changeset?: any;
        applied?: boolean;
        error?: { code: string; message: string; status_code: number; details?: unknown };
      }>;
    }>,

  notifications: (status?: 'pending' | 'acked') =>
    apiFetch(`/notifications${status ? `?status=${status}` : ''}`) as Promise<{ notifications: any[] }>,

  notificationSettings: () =>
    apiFetch('/notification-settings') as Promise<{ settings: any }>,

  reminders: (status?: 'scheduled' | 'sent' | 'acked' | 'canceled' | 'dead') =>
    apiFetch(`/reminders${status ? `?status=${status}` : ''}`) as Promise<{ reminders: any[] }>,

  tickReminders: (limit?: number) =>
    apiFetch(`/reminders/tick${limit ? `?limit=${limit}` : ''}`, { method: 'POST', body: JSON.stringify({}) }) as Promise<{
      processed: number;
      created_notifications: number;
      suppressed?: number;
      push?: { attempted: number; sent: number; failed: number };
    }>,

  pushDevices: (limit?: number) =>
    apiFetch(`/push/devices${limit ? `?limit=${limit}` : ''}`) as Promise<{ devices: any[] }>,

  registerPushDevice: (body: { provider?: 'dev' | 'fcm' | 'apns'; platform?: 'ios' | 'android' | 'web' | 'unknown'; token: string; label?: string }) =>
    apiFetch('/push/devices:register', { method: 'POST', body: JSON.stringify(body) }) as Promise<{ device: any }>,

  disablePushDevice: (id: string) =>
    apiFetch(`/push/devices/${id}:disable`, { method: 'POST', body: JSON.stringify({}) }) as Promise<{ device: any }>,

  pushDeliveries: (params?: { status?: 'pending' | 'sent' | 'failed'; limit?: number }) => {
    const q = new URLSearchParams();
    if (params?.status) q.set('status', params.status);
    if (typeof params?.limit === 'number') q.set('limit', String(params.limit));
    const qs = q.toString();
    return apiFetch(`/push/deliveries${qs ? `?${qs}` : ''}`) as Promise<{ deliveries: any[] }>;
  },

  planTodayPropose: (body: {
    idempotency_key: string;
    dry_run?: boolean;
    date?: string;
    tzid?: string;
    work_start?: string;
    work_end?: string;
    default_task_minutes?: number;
    max_tasks?: number;
    skip_already_timeblocked?: boolean;
    include_overdue?: boolean;
    include_today?: boolean;
  }) =>
    apiFetch('/planning/today:propose', { method: 'POST', body: JSON.stringify(body) }) as Promise<{
      plan: any;
      agent_run?: any;
      changeset: any;
    }>
  ,

  planWeekPropose: (body: {
    idempotency_key: string;
    dry_run?: boolean;
    week_start?: string;
    tzid?: string;
    days?: number;
    work_start?: string;
    work_end?: string;
    default_task_minutes?: number;
    max_tasks?: number;
    skip_already_timeblocked?: boolean;
    include_overdue?: boolean;
    include_within_range?: boolean;
    list_id?: string;
    start_from_today?: boolean;
    clamp_start_to_now?: boolean;
  }) =>
    apiFetch('/planning/week:propose', { method: 'POST', body: JSON.stringify(body) }) as Promise<{
      plan: any;
      agent_run?: any;
      changeset: any;
    }>,

  // Focus Sessions (Pomodoro)
  focusSessions: (params?: { from?: string; to?: string; status?: 'running' | 'finished' | 'canceled'; limit?: number }) => {
    const q = new URLSearchParams();
    if (params?.from) q.set('from', params.from);
    if (params?.to) q.set('to', params.to);
    if (params?.status) q.set('status', params.status);
    if (typeof params?.limit === 'number') q.set('limit', String(params.limit));
    const qs = q.toString();
    return apiFetch(`/focus-sessions${qs ? `?${qs}` : ''}`) as Promise<{ focus_sessions: any[] }>;
  },

  // AI Agents
  agents: (params?: { status?: 'active' | 'paused' | 'archived'; limit?: number }) => {
    const q = new URLSearchParams();
    if (params?.status) q.set('status', params.status);
    if (typeof params?.limit === 'number') q.set('limit', String(params.limit));
    const qs = q.toString();
    return apiFetch(`/agents${qs ? `?${qs}` : ''}`) as Promise<{ agents: any[] }>;
  },

  agentAssignments: (params?: { agent_id?: string; human_user_id?: string; state?: string; limit?: number }) => {
    const q = new URLSearchParams();
    if (params?.agent_id) q.set('agent_id', params.agent_id);
    if (params?.human_user_id) q.set('human_user_id', params.human_user_id);
    if (params?.state) q.set('state', params.state);
    if (typeof params?.limit === 'number') q.set('limit', String(params.limit));
    const qs = q.toString();
    return apiFetch(`/agent-assignments${qs ? `?${qs}` : ''}`) as Promise<{ assignments: any[] }>;
  },

  // AI Settings
  aiSettings: () => apiFetch('/ai-settings') as Promise<{
    settings: {
      provider: string;
      model: string | null;
      apiBaseUrl: string | null;
      enabled: boolean;
      hasApiKey: boolean;
    };
    presets: Record<string, { name: string; models: string[]; defaultBaseUrl: string }>;
  }>,

  updateAiSettings: (body: {
    provider?: string;
    model?: string;
    apiBaseUrl?: string;
    apiKey?: string;
    enabled?: boolean;
  }) => apiFetch('/ai-settings', { method: 'POST', body: JSON.stringify(body) }) as Promise<{ ok: boolean }>,

  testAiConnection: (body: {
    provider: string;
    model?: string;
    apiBaseUrl?: string;
    apiKey?: string;
  }) => apiFetch('/ai-settings/test', { method: 'POST', body: JSON.stringify(body) }) as Promise<{
    success: boolean;
    model?: string;
    error?: string;
  }>,

  aiWeeklyReview: (body?: { scope?: 'mine' | 'boss' }) => apiFetch('/review/ai-weekly', { method: 'POST', body: JSON.stringify(body ?? {}) }) as Promise<{
    ok: boolean;
    weekKey: string;
    generatedAt: string;
    report: string;
    model: string;
  }>
};

export function createEventSource(opts: { types?: string[]; onEvent: (ev: { id: number; type: string; data: any }) => void; }) {
  const base = getApiBase();
  // Desktop SSE runs inside WebKit, not the Tauri invoke proxy. Use the public
  // HTTPS host there to avoid ATS blocking insecure http://IP event streams.
  const eventsBase = isDesktop()
    ? DESKTOP_EVENTS_BASE
    : (base.endsWith('/api') ? base.slice(0, -4) : base);

  const params = new URLSearchParams();
  // Desktop: pass token in query string (EventSource doesn't support custom headers)
  if (isDesktop()) {
    const token = _desktopToken;
    if (token) params.set('token', token);
  }
  if (opts.types?.length) params.set('types', opts.types.join(','));

  const es = new EventSource(`${eventsBase}/events?${params.toString()}`, {
    withCredentials: !isDesktop() // Only for cookie-based auth (web)
  });

  const handler = (e: MessageEvent) => {
    const id = (e as any).lastEventId ? Number((e as any).lastEventId) : 0;
    opts.onEvent({ id, type: e.type, data: JSON.parse(e.data) });
  };

  const eventTypes = [
    'changeset.proposed',
    'changeset.applied',
    'approval.created',
    'approval.approved',
    'approval.rejected',
    'task.created',
    'task.updated',
    'task.deleted',
    'task.restored',
    'task.link.added',
    'task.link.removed',
    'task.instance.updated',
    'timeblock.created',
    'timeblock.updated',
    'timeblock.moved',
    'timeblock.deleted',
    'reminder.created',
    'reminder.updated',
    'reminder.canceled',
    'reminder.retried',
    'reminder.dead_letter',
    'notification.created',
    'notification.acked',
    'notification_settings.updated',
    'agent_run.started',
    'agent_run.succeeded',
    'agent_run.rollback_proposed'
  ];

  for (const t of eventTypes) {
    es.addEventListener(t, handler);
  }

  es.addEventListener('error', () => {
    // Let the browser reconnect.
  });

  return () => {
    es.close();
  };
}
