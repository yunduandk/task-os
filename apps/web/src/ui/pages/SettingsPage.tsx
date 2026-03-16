import React, { useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { api, auth, getApiBase, getToken } from '../../api/client';
import { Toast } from '../../hooks/useToasts';
import { isDesktop as isDesktopRuntime } from '../../platform';

type SettingsPageProps = {
  toast: (t: { kind: Toast['kind']; message: string }) => void;
  activeTabOverride?: string;
  lfEnabled: boolean;
  lfOnline: boolean;
  pendingCount: number;
  conflictCount: number;
  onToggleLocalFirst: (next: boolean) => void;
  onSyncNow: () => void;
  onLogout: () => void;
};

export function SettingsPage(props: SettingsPageProps) {
  const location = useLocation();
  const searchTab = new URLSearchParams(location.search).get('tab');
  const rawActiveTab = props.activeTabOverride || searchTab || location.hash.slice(1) || 'account';
  const mappedActiveTab = rawActiveTab === 'localfirst' || rawActiveTab === 'sync' ? 'import' : rawActiveTab;
  const activeTab = ['account', 'spaces', 'members', 'blocks', 'ai', 'notifications', 'import'].includes(mappedActiveTab)
    ? mappedActiveTab
    : 'account';

  const [me, setMe] = useState<any>(null);
  const [members, setMembers] = useState<any[]>([]);
  const [newMemberEmail, setNewMemberEmail] = useState<string>('');
  const [newMemberName, setNewMemberName] = useState<string>('');
  const [newMemberFeishuOpenId, setNewMemberFeishuOpenId] = useState<string>('');
  const [newMemberRole, setNewMemberRole] = useState<'boss' | 'manager' | 'employee'>('employee');
  const [workspaces, setWorkspaces] = useState<any[]>([]);
  const [newWorkspaceName, setNewWorkspaceName] = useState<string>('');
  const [newWorkspaceFounderFeishuOpenId, setNewWorkspaceFounderFeishuOpenId] = useState<string>('');
  const [myInvitations, setMyInvitations] = useState<any[]>([]);
  const [notif, setNotif] = useState<any>(null);
  const [dndStart, setDndStart] = useState<string>('');
  const [dndEnd, setDndEnd] = useState<string>('');
  const [pushDevices, setPushDevices] = useState<any[]>([]);
  const [jsonText, setJsonText] = useState<string>('');
  const [importBusy, setImportBusy] = useState<boolean>(false);
  const jsonFileInputRef = useRef<HTMLInputElement | null>(null);
  const [blockLists, setBlockLists] = useState<any[]>([]);
  const [selectedBlockId, setSelectedBlockId] = useState<string | null>(null);
  const [blockMembers, setBlockMembers] = useState<any[]>([]);
  const [blockMemberBusy, setBlockMemberBusy] = useState<boolean>(false);
  const [aiPresets, setAiPresets] = useState<Record<string, { name: string; models: string[]; defaultBaseUrl: string }>>({});
  const [aiProvider, setAiProvider] = useState<string>('deepseek');
  const [aiModel, setAiModel] = useState<string>('');
  const [aiBaseUrl, setAiBaseUrl] = useState<string>('');
  const [aiApiKey, setAiApiKey] = useState<string>('');
  const [aiEnabled, setAiEnabled] = useState<boolean>(false);
  const [aiHasApiKey, setAiHasApiKey] = useState<boolean>(false);
  const [aiTesting, setAiTesting] = useState<boolean>(false);
  const [aiSaving, setAiSaving] = useState<boolean>(false);
  const [aiShowApiKey, setAiShowApiKey] = useState<boolean>(false);
  const [aiProviderDropdownOpen, setAiProviderDropdownOpen] = useState<boolean>(false);
  const aiProviderRef = useRef<HTMLDivElement>(null);

  function minToHHMM(min: number | null | undefined) {
    if (typeof min !== 'number' || !Number.isFinite(min)) return '';
    const h = Math.floor(min / 60);
    const m = min % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }

  function hhmmToMin(s: string) {
    const v = s.trim();
    if (!v) return null;
    const m = v.match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return null;
    const hh = Number(m[1]);
    const mm = Number(m[2]);
    if (!Number.isFinite(hh) || !Number.isFinite(mm)) return null;
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
    return hh * 60 + mm;
  }

  async function refresh() {
    const m = await api.me();
    setMe(m.actor);
    const ns = await api.notificationSettings();
    setNotif(ns.settings);
    setDndStart(minToHHMM(ns.settings?.dndStartMin));
    setDndEnd(minToHHMM(ns.settings?.dndEndMin));
    const pd = await api.pushDevices(50).catch(() => ({ devices: [] as any[] }));
    setPushDevices(pd.devices ?? []);
    const ls = await api.lists();
    setBlockLists(ls.lists ?? []);
    const ms = await api.workspaceMembers(200).catch(() => ({ members: [] as any[] }));
    setMembers(ms.members ?? []);
    const ws = await api.workspaces().catch(() => ({ workspaces: [] as any[] }));
    setWorkspaces(ws.workspaces ?? []);
    const inv = await api.myInvitations().catch(() => ({ invitations: [] as any[] }));
    setMyInvitations(inv.invitations ?? []);
  }

  useEffect(() => {
    refresh().catch(() => {});
  }, []);

  async function proposeAndMaybeApply(operations: any[]) {
    const idem = `ui_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    const { changeset } = await api.propose({ idempotency_key: idem, operations });
    if (changeset.policyDecision === 'ALLOW') {
      await api.apply(changeset.id);
      props.toast({ kind: 'ok', message: '已应用' });
      await refresh();
      return;
    }
    if (changeset.policyDecision === 'REQUIRE_APPROVAL') {
      props.toast({ kind: 'warn', message: '需要审批' });
      return;
    }
    props.toast({ kind: 'error', message: '被策略拒绝' });
  }

  async function downloadFile(name: string, contentType: string, bytes: BlobPart) {
    const blob = new Blob([bytes], { type: contentType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  async function exportJson() {
    const base = getApiBase();
    const token = isDesktopRuntime() ? getToken() : '';
    const res = await fetch(`${base}/export/json`, {
      headers: token ? { authorization: `Bearer ${token}` } : undefined,
      credentials: 'include'
    });
    const text = await res.text();
    if (!res.ok) throw new Error(text || `HTTP ${res.status}`);
    const name = `taskos-export-${new Date().toISOString().slice(0, 10)}.json`;
    await downloadFile(name, 'application/json; charset=utf-8', text);
  }

  async function proposeImportJson(rawOverride?: string) {
    const raw = (rawOverride ?? jsonText).trim();
    if (!raw) {
      props.toast({ kind: 'error', message: '请先粘贴 JSON 内容，或选择 JSON 文件' });
      return;
    }
    setImportBusy(true);
    try {
      const exp = JSON.parse(raw);
      const base = getApiBase();
      const token = isDesktopRuntime() ? getToken() : '';
      const idem = `ui_import_json_${Date.now()}_${Math.random().toString(16).slice(2)}`;

      const res = await fetch(`${base}/import/json:propose`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {})
        },
        credentials: 'include',
        body: JSON.stringify({
          idempotency_key: idem,
          export: exp
        })
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) throw new Error(json?.error?.message ?? `HTTP ${res.status}`);

      const changeset = json?.changeset;
      const statusLabel =
        changeset?.status === 'requires_approval'
          ? '需要审批'
          : changeset?.status === 'proposed'
            ? '已提议'
            : changeset?.status === 'applied'
              ? '已应用'
              : (changeset?.status ?? '未知');
      if (changeset?.policyDecision === 'ALLOW') {
        await api.apply(changeset.id);
        props.toast({ kind: 'ok', message: 'JSON 导入成功（已应用）' });
      } else {
        props.toast({ kind: 'warn', message: `JSON 导入已提交（${statusLabel}）` });
      }
    } finally {
      setImportBusy(false);
    }
  }

  async function onImportJsonClick() {
    if (jsonText.trim()) {
      await proposeImportJson();
      return;
    }
    jsonFileInputRef.current?.click();
  }

  async function onJsonFileSelected(file: File | null) {
    if (!file) return;
    try {
      const text = await file.text();
      setJsonText(text);
      await proposeImportJson(text);
    } catch {
      props.toast({ kind: 'error', message: '读取 JSON 文件失败' });
    } finally {
      if (jsonFileInputRef.current) jsonFileInputRef.current.value = '';
    }
  }

  useEffect(() => {
    if (!aiProviderDropdownOpen) return;
    const handleClick = (e: MouseEvent) => {
      if (aiProviderRef.current && !aiProviderRef.current.contains(e.target as Node)) {
        setAiProviderDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [aiProviderDropdownOpen]);

  useEffect(() => {
    if (activeTab === 'ai') {
      loadAiSettings().catch(() => {});
    }
  }, [activeTab]);

  async function loadAiSettings() {
    const data = await api.aiSettings();
    setAiPresets(data.presets || {});
    setAiProvider(data.settings?.provider || 'deepseek');
    setAiModel(data.settings?.model || '');
    setAiBaseUrl(data.settings?.apiBaseUrl || '');
    setAiEnabled(data.settings?.enabled || false);
    setAiHasApiKey(data.settings?.hasApiKey || false);
  }

  async function saveAiSettings() {
    setAiSaving(true);
    try {
      const body: any = {
        provider: aiProvider,
        enabled: aiEnabled
      };
      if (aiModel) body.model = aiModel;
      if (aiBaseUrl) body.apiBaseUrl = aiBaseUrl;
      if (aiApiKey) body.apiKey = aiApiKey;

      await api.updateAiSettings(body);
      props.toast({ kind: 'ok', message: 'AI 设置已保存' });
      setAiApiKey('');
      await loadAiSettings();
    } catch (e: any) {
      props.toast({ kind: 'error', message: e?.error?.message || '保存失败' });
    } finally {
      setAiSaving(false);
    }
  }

  async function testAiConnection() {
    if (!aiApiKey && !aiHasApiKey) {
      props.toast({ kind: 'error', message: '请先填写 API Key' });
      return;
    }

    setAiTesting(true);
    try {
      const body: any = {
        provider: aiProvider || 'deepseek',
        model: aiModel || undefined,
        apiBaseUrl: aiBaseUrl || undefined
      };
      if (aiApiKey) body.apiKey = aiApiKey;

      const data = await api.testAiConnection(body);
      if (data.success) {
        props.toast({ kind: 'ok', message: `连接成功！模型: ${data.model || '未知'}` });
      } else {
        props.toast({ kind: 'error', message: data.error || '连接失败' });
      }
    } catch (e: any) {
      const errMsg = e?.error?.message || e?.message || '测试失败';
      props.toast({ kind: 'error', message: errMsg });
    } finally {
      setAiTesting(false);
    }
  }

  const tabTitles: Record<string, string> = {
    account: '账号设置',
    spaces: '空间管理',
    members: '成员管理',
    blocks: '区块权限',
    ai: 'AI 设置',
    notifications: '提醒与通知',
    import: '导入导出'
  };

  const renderAccountTab = () => (
    <>
      <div className="block">
        <div className="h2" style={{ marginBottom: '16px' }}>当前身份</div>
        {me ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '12px 16px', background: 'var(--washi)', borderRadius: '12px' }}>
              <div style={{ width: '40px', height: '40px', borderRadius: '50%', background: 'var(--kochiku)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'white', fontWeight: 600 }}>
                {me.actorType === 'human' ? '👤' : '🤖'}
              </div>
              <div style={{ flex: 1 }}>
                <div style={{ fontWeight: 500 }}>{me.actorType === 'human' ? '人类用户' : 'AI Agent'}</div>
                <div className="muted small" style={{ fontFamily: 'monospace' }}>ID: {me.actorId?.slice(0, 16)}...</div>
              </div>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '120px 1fr', gap: '8px 16px', padding: '16px', background: 'var(--washi)', borderRadius: '12px' }}>
              <div className="muted small">Workspace</div>
              <div style={{ fontFamily: 'monospace', fontSize: '13px' }}>{me.workspaceId}</div>
              <div className="muted small">角色</div>
              <div><span style={{ padding: '4px 12px', background: 'var(--kochiku)', color: 'white', borderRadius: '12px', fontSize: '12px', fontWeight: 500 }}>{me.role || 'member'}</span></div>
              <div className="muted small">权限</div>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                {(me.scopes || []).map((s: string) => (
                  <span key={s} style={{ padding: '2px 8px', background: 'rgba(16,20,26,0.3)', borderRadius: '4px', fontSize: '12px' }}>{s}</span>
                ))}
              </div>
            </div>
          </div>
        ) : (
          <div className="muted">加载中...</div>
        )}
      </div>

      <div className="block">
        <div className="h2" style={{ marginBottom: '16px' }}>本地优先</div>
        <div className="muted small" style={{ marginBottom: '16px' }}>
          在线时访问页面会自动做一次本地/云端同步。这里仅保留开关和状态查看。
        </div>
        <div style={{ display: 'flex', gap: '12px', alignItems: 'center', flexWrap: 'wrap' }}>
          <button onClick={() => props.onToggleLocalFirst(!props.lfEnabled)}>
            {props.lfEnabled ? '关闭本地优先' : '开启本地优先'}
          </button>
          <button className="secondary" onClick={() => props.onSyncNow()}>
            立即同步
          </button>
          <span className="muted small">网络: {props.lfOnline ? '在线' : '离线'}</span>
          <span className="muted small">待同步: {props.pendingCount}</span>
          <span className="muted small">冲突: {props.conflictCount}</span>
        </div>
      </div>
    </>
  );

  const renderMembersTab = () => (
    <>
      <div className="block">
        <div className="h2">成员管理</div>
        <div className="muted small" style={{ marginBottom: '16px' }}>
          BOSS/管理 可管理成员；员工仅可查看。角色说明：BOSS(最高权限)、管理(查看/审批被授权区块)、员工(仅查看/修改指派给自己的清单)。
        </div>
        <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', marginBottom: '20px' }}>
          <input value={newMemberEmail} onChange={(e) => setNewMemberEmail(e.target.value)} placeholder="email@example.com" style={{ flex: '1 1 200px', padding: '10px 14px', borderRadius: '8px', border: '1px solid var(--stroke)' }} />
          <input value={newMemberName} onChange={(e) => setNewMemberName(e.target.value)} placeholder="display name (可选)" style={{ flex: '1 1 150px', padding: '10px 14px', borderRadius: '8px', border: '1px solid var(--stroke)' }} />
          <input value={newMemberFeishuOpenId} onChange={(e) => setNewMemberFeishuOpenId(e.target.value)} placeholder="Feishu open_id (必填)" style={{ flex: '1 1 220px', padding: '10px 14px', borderRadius: '8px', border: '1px solid var(--stroke)' }} />
          <select value={newMemberRole} onChange={(e) => setNewMemberRole(e.target.value as any)} style={{ padding: '10px 14px', borderRadius: '8px', border: '1px solid var(--stroke)', minWidth: '100px' }}>
            <option value="employee">员工</option>
            <option value="manager">管理</option>
            <option value="boss">BOSS</option>
          </select>
          <button
            onClick={() => {
              const email = newMemberEmail.trim();
              const feishuOpenId = newMemberFeishuOpenId.trim();
              if (!email) {
                props.toast({ kind: 'error', message: 'Email 不能为空' });
                return;
              }
              if (!feishuOpenId) {
                props.toast({ kind: 'error', message: 'Feishu open_id 不能为空' });
                return;
              }
              proposeAndMaybeApply([
                {
                  type: 'workspace.member.add',
                  member: {
                    email,
                    displayName: newMemberName.trim() ? newMemberName.trim() : undefined,
                    feishuOpenId,
                    role: newMemberRole
                  }
                }
              ])
                .then(() => {
                  setNewMemberEmail('');
                  setNewMemberName('');
                  setNewMemberFeishuOpenId('');
                  setNewMemberRole('employee');
                })
                .catch((e) => props.toast({ kind: 'error', message: e?.error?.message ?? 'Error' }));
            }}
            style={{ padding: '10px 20px' }}
          >
            添加 / 更新
          </button>
        </div>
        <div className="table">
          {members.map((m: any) => (
            <div key={m.user?.id} className="row agentRow">
              <div className="title">{m.user?.displayName || m.user?.email}</div>
              <div className="meta">
                {m.user?.email}
                {m.user?.feishuOpenId ? ` · 飞书ID ${m.user.feishuOpenId}` : ' · 未填写飞书ID'}
              </div>
              <select
                value={String(m.role ?? 'employee')}
                onChange={(e) => {
                  const role = e.target.value;
                  proposeAndMaybeApply([{ type: 'workspace.member.update_role', userId: m.user.id, role }]).catch((err) =>
                    props.toast({ kind: 'error', message: err?.error?.message ?? 'Error' })
                  );
                }}
              >
                <option value="employee">员工</option>
                <option value="manager">管理</option>
                <option value="boss">BOSS</option>
              </select>
              <button
                className="danger"
                onClick={() => {
                  proposeAndMaybeApply([{ type: 'workspace.member.remove', userId: m.user.id }]).catch((err) =>
                    props.toast({ kind: 'error', message: err?.error?.message ?? 'Error' })
                  );
                }}
              >
                移除
              </button>
            </div>
          ))}
          {members.length === 0 ? <div className="empty">No members</div> : null}
        </div>
      </div>
    </>
  );

  const renderSpacesTab = () => (
    <>
      <div className="block">
        <div className="h2">我的空间</div>
        <div className="muted small" style={{ marginBottom: '16px' }}>
          管理您所属的空间。只有 BOSS 可以创建区块。
        </div>
        <div className="table">
          {workspaces.map((ws: any) => (
            <div key={ws.id} className="row agentRow">
              <div className="title">{ws.name}</div>
              <div className="meta">
                <span style={{ padding: '2px 8px', background: ws.role === 'boss' ? 'var(--kochiku)' : ws.role === 'manager' ? 'var(--accent)' : 'var(--washi)', color: ws.role === 'boss' ? 'white' : 'inherit', borderRadius: '4px', fontSize: '12px', marginRight: '8px' }}>
                  {ws.role === 'boss' ? 'BOSS' : ws.role === 'manager' ? '管理' : '员工'}
                </span>
              </div>
              {me?.workspaceId !== ws.id ? (
                <button
                  className="danger"
                  onClick={async () => {
                    if (!confirm('确定要退出此空间吗？')) return;
                    try {
                      await api.leaveWorkspace(ws.id);
                      props.toast({ kind: 'ok', message: '已退出空间' });
                      refresh().catch(() => {});
                    } catch (e: any) {
                      props.toast({ kind: 'error', message: e?.error?.message ?? 'Error' });
                    }
                  }}
                >
                  退出
                </button>
              ) : null}
            </div>
          ))}
          {workspaces.length === 0 ? <div className="empty">No workspaces</div> : null}
        </div>
      </div>

      <div className="block">
        <div className="h2">创建新空间</div>
        <div className="meta" style={{ marginBottom: '8px' }}>创建前请填写创始人飞书 open_id（必填）</div>
        <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap' }}>
          <input value={newWorkspaceName} onChange={(e) => setNewWorkspaceName(e.target.value)} placeholder="空间名称" style={{ flex: '1 1 200px', padding: '10px 14px', borderRadius: '8px', border: '1px solid var(--stroke)' }} />
          <input value={newWorkspaceFounderFeishuOpenId} onChange={(e) => setNewWorkspaceFounderFeishuOpenId(e.target.value)} placeholder="创始人 Feishu open_id（必填）" style={{ flex: '1 1 260px', padding: '10px 14px', borderRadius: '8px', border: '1px solid var(--stroke)' }} />
          <button
            onClick={async () => {
              const name = newWorkspaceName.trim();
              const founderFeishuOpenId = newWorkspaceFounderFeishuOpenId.trim();
              if (!name) {
                props.toast({ kind: 'error', message: '名称不能为空' });
                return;
              }
              if (!founderFeishuOpenId) {
                props.toast({ kind: 'error', message: '请先填写创始人飞书 open_id' });
                return;
              }
              try {
                await api.createWorkspace(name, founderFeishuOpenId);
                setNewWorkspaceName('');
                setNewWorkspaceFounderFeishuOpenId('');
                props.toast({ kind: 'ok', message: '空间创建成功，您已成为 BOSS' });
                refresh().catch(() => {});
              } catch (e: any) {
                props.toast({ kind: 'error', message: e?.error?.message ?? 'Error' });
              }
            }}
            disabled={!newWorkspaceName.trim() || !newWorkspaceFounderFeishuOpenId.trim()}
            style={{ padding: '10px 20px' }}
          >
            创建空间
          </button>
        </div>
      </div>

      {myInvitations.length > 0 ? (
        <div className="block">
          <div className="h2">待处理邀请</div>
          <div className="table">
            {myInvitations.map((inv: any) => (
              <div key={inv.id} className="row agentRow">
                <div className="title">{inv.workspace?.name || '未知空间'}</div>
                <div className="meta">
                  邀请人: {inv.inviter?.displayName || '未知'} | 角色:
                  <span style={{ padding: '2px 8px', background: inv.role === 'boss' ? 'var(--kochiku)' : inv.role === 'manager' ? 'var(--accent)' : 'var(--washi)', color: inv.role === 'boss' ? 'white' : 'inherit', borderRadius: '4px', fontSize: '12px' }}>
                    {inv.role === 'boss' ? 'BOSS' : inv.role === 'manager' ? '管理' : '员工'}
                  </span>
                </div>
                <div style={{ display: 'flex', gap: '8px' }}>
                  <button
                    onClick={async () => {
                      try {
                        await api.acceptInvitation(inv.id);
                        props.toast({ kind: 'ok', message: '已加入空间' });
                        refresh().catch(() => {});
                      } catch (e: any) {
                        props.toast({ kind: 'error', message: e?.error?.message ?? 'Error' });
                      }
                    }}
                  >
                    接受
                  </button>
                  <button
                    className="danger"
                    onClick={async () => {
                      try {
                        await api.declineInvitation(inv.id);
                        props.toast({ kind: 'ok', message: '已拒绝邀请' });
                        refresh().catch(() => {});
                      } catch (e: any) {
                        props.toast({ kind: 'error', message: e?.error?.message ?? 'Error' });
                      }
                    }}
                  >
                    拒绝
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </>
  );

  const renderBlocksTab = () => (
    <>
      <div className="block">
        <div className="h2">区块权限管理</div>
        <div className="muted small" style={{ marginBottom: '16px' }}>
          管理区块的访问权限。选择一个区块来设置成员权限。BOSS/管理 可以设置权限。
        </div>
        <div className="table" style={{ marginBottom: '20px' }}>
          <div className="row" style={{ fontWeight: 600, background: 'var(--washi)', gridTemplateColumns: '1fr 100px' }}>
            <div className="title" style={{ whiteSpace: 'normal', overflow: 'visible' }}>区块名称</div>
            <div className="meta">访问模式</div>
          </div>
          {blockLists.map((list: any) => (
            <div
              key={list.id}
              className={`row ${selectedBlockId === list.id ? 'selected' : ''}`}
              style={{ cursor: 'pointer', gridTemplateColumns: '1fr 100px' }}
              onClick={async () => {
                setSelectedBlockId(list.id);
                try {
                  const res = await api.listMembers(list.id);
                  setBlockMembers(res.members ?? []);
                } catch {
                  setBlockMembers([]);
                }
              }}
            >
              <div className="title" style={{ whiteSpace: 'normal', overflow: 'visible' }}>{list.name}</div>
              <div className="meta">
                <span style={{ padding: '2px 8px', background: list.access === 'restricted' ? 'var(--kochiku)' : 'var(--washi)', color: list.access === 'restricted' ? 'white' : 'inherit', borderRadius: '4px', fontSize: '12px' }}>
                  {list.access === 'restricted' ? '受限' : '全员可见'}
                </span>
              </div>
            </div>
          ))}
          {blockLists.length === 0 ? <div className="empty">暂无区块</div> : null}
        </div>
      </div>

      {selectedBlockId ? (
        <div className="block">
          <div className="h2">权限设置: {blockLists.find((l: any) => l.id === selectedBlockId)?.name}</div>
          <div style={{ marginBottom: '20px' }}>
            <div className="muted small" style={{ marginBottom: '8px' }}>访问模式</div>
            <div style={{ display: 'flex', gap: '12px' }}>
              <button
                className={blockLists.find((l: any) => l.id === selectedBlockId)?.access === 'workspace' ? 'primary' : ''}
                onClick={async () => {
                  try {
                    setBlockMemberBusy(true);
                    await api.updateListAccess(selectedBlockId, 'workspace');
                    props.toast({ kind: 'ok', message: '已设置为全员可见' });
                    refresh().catch(() => {});
                  } catch (e: any) {
                    props.toast({ kind: 'error', message: e?.error?.message ?? 'Error' });
                  } finally {
                    setBlockMemberBusy(false);
                  }
                }}
                disabled={blockMemberBusy}
              >
                全员可见
              </button>
              <button
                className={blockLists.find((l: any) => l.id === selectedBlockId)?.access === 'restricted' ? 'primary' : ''}
                onClick={async () => {
                  try {
                    setBlockMemberBusy(true);
                    await api.updateListAccess(selectedBlockId, 'restricted');
                    props.toast({ kind: 'ok', message: '已设置为受限访问' });
                    refresh().catch(() => {});
                  } catch (e: any) {
                    props.toast({ kind: 'error', message: e?.error?.message ?? 'Error' });
                  } finally {
                    setBlockMemberBusy(false);
                  }
                }}
                disabled={blockMemberBusy}
              >
                受限（仅授权成员）
              </button>
            </div>
            <div className="muted small" style={{ marginTop: '8px' }}>全员可见：所有空间成员可访问 | 受限：仅授权成员可访问</div>
          </div>

          <div>
            <div className="muted small" style={{ marginBottom: '8px' }}>成员权限</div>
            <div className="table">
              <div className="row" style={{ fontWeight: 600, background: 'var(--washi)', gridTemplateColumns: '1fr 120px 80px' }}>
                <div className="title" style={{ whiteSpace: 'normal', overflow: 'visible' }}>成员</div>
                <div className="meta">权限</div>
                <div style={{ width: '80px' }}></div>
              </div>
              {members.map((m: any) => {
                const bm = blockMembers.find((row: any) => row.user?.id === m.user?.id);
                return (
                  <div key={m.user?.id} className="row" style={{ gridTemplateColumns: '1fr 120px 80px' }}>
                    <div className="title" style={{ whiteSpace: 'normal', overflow: 'visible' }}>
                      {m.user?.displayName || m.user?.email}
                      <span style={{ marginLeft: '8px', padding: '1px 6px', background: m.role === 'boss' ? 'var(--kochiku)' : m.role === 'manager' ? 'var(--accent)' : 'var(--washi)', color: m.role === 'boss' ? 'white' : 'inherit', borderRadius: '4px', fontSize: '10px' }}>
                        {m.role === 'boss' ? 'BOSS' : m.role === 'manager' ? '管理' : '员工'}
                      </span>
                    </div>
                    <div className="meta">
                      {bm ? (
                        <select
                          value={bm.role}
                          onChange={async (e) => {
                            const newRole = e.target.value as 'viewer' | 'editor';
                            try {
                              setBlockMemberBusy(true);
                              await api.setListMember(selectedBlockId, m.user.id, newRole);
                              props.toast({ kind: 'ok', message: '权限已更新' });
                              const res = await api.listMembers(selectedBlockId);
                              setBlockMembers(res.members ?? []);
                            } catch (err: any) {
                              props.toast({ kind: 'error', message: err?.error?.message ?? 'Error' });
                            } finally {
                              setBlockMemberBusy(false);
                            }
                          }}
                          disabled={blockMemberBusy}
                          style={{ padding: '4px 8px', borderRadius: '4px' }}
                        >
                          <option value="viewer">仅查看</option>
                          <option value="editor">可编辑</option>
                        </select>
                      ) : (
                        <span className="muted">未授权</span>
                      )}
                    </div>
                    <div style={{ width: '80px', textAlign: 'right' }}>
                      {bm ? (
                        <button
                          className="small danger"
                          onClick={async () => {
                            try {
                              setBlockMemberBusy(true);
                              await api.removeListMember(selectedBlockId, m.user.id);
                              props.toast({ kind: 'ok', message: '已移除权限' });
                              const res = await api.listMembers(selectedBlockId);
                              setBlockMembers(res.members ?? []);
                            } catch (err: any) {
                              props.toast({ kind: 'error', message: err?.error?.message ?? 'Error' });
                            } finally {
                              setBlockMemberBusy(false);
                            }
                          }}
                          disabled={blockMemberBusy}
                        >
                          移除
                        </button>
                      ) : (
                        <button
                          className="small"
                          onClick={async () => {
                            try {
                              setBlockMemberBusy(true);
                              await api.setListMember(selectedBlockId, m.user.id, 'viewer');
                              props.toast({ kind: 'ok', message: '已添加查看权限' });
                              const res = await api.listMembers(selectedBlockId);
                              setBlockMembers(res.members ?? []);
                            } catch (err: any) {
                              props.toast({ kind: 'error', message: err?.error?.message ?? 'Error' });
                            } finally {
                              setBlockMemberBusy(false);
                            }
                          }}
                          disabled={blockMemberBusy}
                        >
                          授权
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
              {members.length === 0 ? <div className="empty">暂无成员</div> : null}
            </div>
          </div>
        </div>
      ) : null}
    </>
  );

  const renderNotificationsTab = () => (
    <>
      <div className="block">
        <div className="h2" style={{ marginBottom: '8px' }}>通知</div>
        <div className="muted small" style={{ marginBottom: '16px' }}>配置邮件/推送渠道、免打扰时段。推送目标变更仍需策略审批。</div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginBottom: '20px' }}>
          <label className="small">主邮箱</label>
          <input value={notif?.primaryEmail || ''} onChange={(e) => setNotif((n: any) => ({ ...n, primaryEmail: e.target.value }))} placeholder="name@example.com" style={{ padding: '10px 14px', borderRadius: '8px', border: '1px solid var(--stroke)' }} />
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
            <input type="checkbox" checked={notif?.emailEnabled || false} onChange={(e) => setNotif((n: any) => ({ ...n, emailEnabled: e.target.checked }))} />
            <span>启用邮件通知</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
            <input type="checkbox" checked={notif?.pushEnabled || false} onChange={(e) => setNotif((n: any) => ({ ...n, pushEnabled: e.target.checked }))} />
            <span>启用推送通知</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginTop: '8px' }}>
            <span>免打扰</span>
            <input value={dndStart} onChange={(e) => setDndStart(e.target.value)} placeholder="22:00" style={{ width: '80px', padding: '8px 12px', borderRadius: '8px', border: '1px solid var(--stroke)' }} />
            <span>至</span>
            <input value={dndEnd} onChange={(e) => setDndEnd(e.target.value)} placeholder="08:00" style={{ width: '80px', padding: '8px 12px', borderRadius: '8px', border: '1px solid var(--stroke)' }} />
          </div>
          <button
            onClick={() => {
              const dndStartMin = hhmmToMin(dndStart);
              const dndEndMin = hhmmToMin(dndEnd);
              if ((dndStart && dndStartMin === null) || (dndEnd && dndEndMin === null)) {
                props.toast({ kind: 'error', message: '免打扰时间格式错误，请使用 HH:MM' });
                return;
              }
              proposeAndMaybeApply([
                {
                  type: 'notification.settings.update',
                  settings: {
                    primaryEmail: notif?.primaryEmail || null,
                    emailEnabled: !!notif?.emailEnabled,
                    pushEnabled: !!notif?.pushEnabled,
                    dndStartMin,
                    dndEndMin
                  }
                }
              ]).catch((e: any) => props.toast({ kind: 'error', message: e?.error?.message ?? 'Error' }));
            }}
            style={{ padding: '10px 20px', marginTop: '8px' }}
          >
            保存通知设置
          </button>
        </div>
      </div>

      <div className="block" style={{ marginTop: '24px' }}>
        <div className="h2" style={{ marginBottom: '8px' }}>推送设备</div>
        <div className="table">
          {pushDevices.map((d: any) => (
            <div key={d.id} className="row agentRow">
              <div className="title">{d.label || d.pushToken?.slice(0, 16)}</div>
              <div className="meta">{d.platform}</div>
              <div className="meta">{d.provider}</div>
              <button
                className="danger"
                onClick={() =>
                  api
                    .disablePushDevice(d.id)
                    .then(() => refresh())
                    .catch((e: any) => props.toast({ kind: 'error', message: e?.error?.message ?? 'Error' }))
                }
              >
                移除
              </button>
              <div />
            </div>
          ))}
          {pushDevices.length === 0 ? <div className="empty">暂无设备</div> : null}
        </div>
      </div>
    </>
  );

  const renderImportTab = () => (
    <>
      <div className="block">
        <div className="h2" style={{ marginBottom: '8px' }}>JSON 导入 / 导出</div>
        <div style={{ display: 'flex', gap: '12px', marginBottom: '24px' }}>
          <button onClick={() => exportJson().catch((e) => props.toast({ kind: 'error', message: e?.message ?? 'Error' }))}>导出 JSON</button>
          <button onClick={() => onImportJsonClick()} disabled={importBusy}>导入 JSON</button>
          <input
            ref={jsonFileInputRef}
            type="file"
            accept=".json,application/json"
            style={{ display: 'none' }}
            onChange={(e) => onJsonFileSelected(e.target.files?.[0] ?? null)}
          />
        </div>
        <div>
          <textarea
            value={jsonText}
            onChange={(e) => setJsonText(e.target.value)}
            style={{ width: '100%', height: 120, marginTop: '8px', padding: '10px 14px', borderRadius: '8px', border: '1px solid var(--stroke)', fontFamily: 'monospace', fontSize: '13px' }}
          />
        </div>
      </div>
    </>
  );

  const renderAiTab = () => {
    const preset = aiPresets[aiProvider];
    const models = preset?.models || [];
    const defaultUrl = preset?.defaultBaseUrl || '';

    return (
      <>
        <div className="block">
          <div className="h2" style={{ marginBottom: '8px' }}>AI 模型配置</div>
          <div className="muted small" style={{ marginBottom: '16px' }}>配置 AI 模型以启用智能任务整理功能</div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '20px', padding: '12px 16px', background: 'var(--washi)', borderRadius: '8px' }}>
            <span style={{ flex: 1 }}>启用 AI 功能</span>
            <button
              onClick={() => setAiEnabled(!aiEnabled)}
              style={{ padding: '8px 16px', borderRadius: '20px', border: 'none', background: aiEnabled ? 'var(--accent)' : 'var(--washi-dark)', color: aiEnabled ? '#fff' : 'var(--ink-medium)', cursor: 'pointer', fontWeight: 500 }}
            >
              {aiEnabled ? '已启用' : '已禁用'}
            </button>
          </div>

          <div style={{ marginBottom: '16px', maxWidth: '400px' }}>
            <label style={{ display: 'block', marginBottom: '6px', fontWeight: 500 }}>模型提供商</label>
            <div ref={aiProviderRef} style={{ position: 'relative' }}>
              <button
                onClick={() => setAiProviderDropdownOpen(!aiProviderDropdownOpen)}
                style={{ width: '100%', padding: '10px 14px', borderRadius: '8px', border: '1px solid var(--washi-dark)', background: 'var(--washi)', color: 'var(--text)', fontSize: '14px', cursor: 'pointer', textAlign: 'left', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}
              >
                <span>{aiPresets[aiProvider]?.name || aiProvider}</span>
                <span style={{ fontSize: '12px' }}>{aiProviderDropdownOpen ? '▲' : '▼'}</span>
              </button>
              {aiProviderDropdownOpen ? (
                <div style={{ position: 'absolute', top: '100%', left: 0, right: 0, marginTop: '4px', background: 'var(--washi)', border: '1px solid var(--washi-dark)', borderRadius: '8px', boxShadow: '0 4px 12px rgba(0,0,0,0.15)', zIndex: 1000, maxHeight: '300px', overflowY: 'auto' }}>
                  {Object.entries(aiPresets).map(([key, val]) => (
                    <div
                      key={key}
                      onClick={() => {
                        setAiProvider(key);
                        const nextPreset = aiPresets[key];
                        if (nextPreset) {
                          setAiBaseUrl(nextPreset.defaultBaseUrl);
                          setAiModel(nextPreset.models.length > 0 ? nextPreset.models[0] : '');
                        }
                        setAiProviderDropdownOpen(false);
                      }}
                      style={{ padding: '10px 14px', cursor: 'pointer', background: aiProvider === key ? 'var(--ink-deep)' : 'transparent', color: aiProvider === key ? '#fff' : 'var(--text)', transition: 'background 0.1s' }}
                      onMouseEnter={(e) => {
                        if (aiProvider !== key) e.currentTarget.style.background = 'var(--washi-dark)';
                      }}
                      onMouseLeave={(e) => {
                        if (aiProvider !== key) e.currentTarget.style.background = 'transparent';
                      }}
                    >
                      {val.name}
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          </div>

          <div style={{ marginBottom: '16px', maxWidth: '500px' }}>
            <label style={{ display: 'block', marginBottom: '6px', fontWeight: 500 }}>
              模型
              {models.length > 0 ? <span className="muted" style={{ fontWeight: 400, marginLeft: '8px', fontSize: '12px' }}>(可点击选择预设或手动输入)</span> : null}
            </label>
            {models.length > 0 ? (
              <div style={{ marginBottom: '8px', display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                {models.map((m: string) => (
                  <button
                    key={m}
                    onClick={() => setAiModel(m)}
                    style={{ padding: '6px 12px', borderRadius: '16px', border: '1px solid var(--washi-dark)', background: aiModel === m ? 'var(--accent)' : 'var(--washi)', color: aiModel === m ? '#fff' : 'var(--text)', fontSize: '12px', cursor: 'pointer' }}
                  >
                    {m}
                  </button>
                ))}
              </div>
            ) : null}
            <input
              type="text"
              value={aiModel}
              onChange={(e) => setAiModel(e.target.value)}
              placeholder={models.length > 0 ? '或输入自定义模型名称' : '例如: kimi k2p5, gpt-4o'}
              style={{ width: '100%', padding: '10px 14px', borderRadius: '8px', border: '1px solid var(--washi-dark)', background: 'var(--washi)', color: 'var(--text)', fontSize: '14px' }}
            />
            {aiModel ? <div className="muted small" style={{ marginTop: '4px' }}>当前模型: {aiModel}</div> : null}
          </div>

          <div style={{ marginBottom: '16px', maxWidth: '500px' }}>
            <label style={{ display: 'block', marginBottom: '6px', fontWeight: 500 }}>API 地址</label>
            <input
              type="text"
              value={aiBaseUrl}
              onChange={(e) => setAiBaseUrl(e.target.value)}
              placeholder={defaultUrl || 'https://api.example.com/v1'}
              style={{ width: '100%', padding: '10px 14px', borderRadius: '8px', border: '1px solid var(--washi-dark)', background: 'var(--washi)', color: 'var(--text)' }}
            />
            {defaultUrl ? <div className="muted small" style={{ marginTop: '4px' }}>默认: {defaultUrl}</div> : null}
          </div>

          <div style={{ marginBottom: '20px', maxWidth: '500px' }}>
            <label style={{ display: 'block', marginBottom: '6px', fontWeight: 500 }}>
              API Key
              {aiHasApiKey && !aiApiKey ? <span style={{ color: 'var(--accent)', marginLeft: '8px' }}>● 已设置</span> : null}
            </label>
            <div style={{ display: 'flex', gap: '8px' }}>
              <input
                type={aiShowApiKey ? 'text' : 'password'}
                value={aiApiKey}
                onChange={(e) => setAiApiKey(e.target.value)}
                placeholder={aiHasApiKey ? '输入新的 API Key 以更新' : '输入 API Key'}
                style={{ flex: 1, padding: '10px 14px', borderRadius: '8px', border: '1px solid var(--washi-dark)', background: 'var(--washi)', color: 'var(--text)' }}
              />
              <button onClick={() => setAiShowApiKey(!aiShowApiKey)} style={{ padding: '10px 12px', borderRadius: '8px', border: '1px solid var(--washi-dark)', background: 'var(--washi)', cursor: 'pointer' }}>
                {aiShowApiKey ? '🙈' : '👁️'}
              </button>
            </div>
            <div className="muted small" style={{ marginTop: '4px' }}>API Key 将被加密存储</div>
          </div>

          <div style={{ display: 'flex', gap: '12px' }}>
            <button
              onClick={() => testAiConnection().catch(() => {})}
              disabled={aiTesting}
              style={{ padding: '10px 20px', borderRadius: '8px', border: '1px solid var(--ink-deep)', background: 'var(--washi)', color: 'var(--ink-deep)', cursor: aiTesting ? 'wait' : 'pointer', opacity: aiTesting ? 0.6 : 1 }}
            >
              {aiTesting ? '测试中...' : '🔍 测试连接'}
            </button>
            <button
              onClick={() => saveAiSettings().catch(() => {})}
              disabled={aiSaving}
              style={{ padding: '10px 20px', borderRadius: '8px', border: 'none', background: 'var(--ink-deep)', color: '#fff', cursor: aiSaving ? 'wait' : 'pointer', opacity: aiSaving ? 0.6 : 1 }}
            >
              {aiSaving ? '保存中...' : '💾 保存设置'}
            </button>
          </div>
        </div>

        <div className="block" style={{ marginTop: '24px' }}>
          <div className="h2" style={{ marginBottom: '12px' }}>使用说明</div>
          <div style={{ fontSize: '14px', lineHeight: 1.7, color: 'var(--ink-medium)' }}>
            <p style={{ marginBottom: '8px' }}>1. 选择您的 AI 模型提供商</p>
            <p style={{ marginBottom: '8px' }}>2. 填写 API Key（从提供商官网获取）</p>
            <p style={{ marginBottom: '8px' }}>3. 点击「测试连接」验证配置</p>
            <p style={{ marginBottom: '8px' }}>4. 保存设置后启用 AI 功能</p>
            <p style={{ marginTop: '16px' }}><strong>支持的功能：</strong>收集箱一键整理、智能任务分配建议</p>
          </div>
        </div>
      </>
    );
  };

  const renderContent = () => {
    switch (activeTab) {
      case 'account': return renderAccountTab();
      case 'spaces': return renderSpacesTab();
      case 'members': return renderMembersTab();
      case 'blocks': return renderBlocksTab();
      case 'ai': return renderAiTab();
      case 'notifications': return renderNotificationsTab();
      case 'import': return renderImportTab();
      default: return renderAccountTab();
    }
  };

  return (
    <div className="page">
      <div className="pageHeader">
        <div>
          <div className="h1">{tabTitles[activeTab] || '设置'}</div>
          <div className="muted">管理您的账号和系统设置</div>
        </div>
        <button onClick={() => refresh().catch(() => {})}>刷新</button>
      </div>
      {renderContent()}
    </div>
  );
}
