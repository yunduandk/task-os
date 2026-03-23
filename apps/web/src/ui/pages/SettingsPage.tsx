import React, { useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { api, auth, getApiBase, getToken } from '../../api/client';
import { previewNotificationSound } from '../../desktop/alerts';
import { Toast } from '../../hooks/useToasts';
import { getPlatform, isDesktop as isDesktopRuntime } from '../../platform';
import {
  DEFAULT_NOTIFICATION_PREFS,
  getSavedNotificationPrefs,
  MAX_CUSTOM_SOUND_BYTES,
  NOTIFICATION_SOUND_PRESETS,
  NotificationPrefs,
  persistNotificationPrefs
} from '../notificationPrefs';
import { APP_THEMES, AppTheme } from '../theme';

type SettingsPageProps = {
  toast: (t: { kind: Toast['kind']; message: string }) => void;
  activeTabOverride?: string;
  lfEnabled: boolean;
  lfOnline: boolean;
  pendingCount: number;
  conflictCount: number;
  theme: AppTheme;
  onThemeChange: (theme: AppTheme) => void;
  onToggleLocalFirst: (next: boolean) => void;
  onSyncNow: () => void;
  onLogout: () => void;
  onWorkspaceSwitched?: (payload: {
    actor: { workspaceId: string; actorType: string; actorId: string; scopes: string[]; role?: 'boss' | 'employee' };
    workspace: { id: string; name: string };
  }) => Promise<void> | void;
};

export function SettingsPage(props: SettingsPageProps) {
  const location = useLocation();
  const searchTab = new URLSearchParams(location.search).get('tab');
  const rawActiveTab = props.activeTabOverride || searchTab || location.hash.slice(1) || 'account';
  const mappedActiveTab = rawActiveTab === 'localfirst' || rawActiveTab === 'sync' ? 'import' : rawActiveTab;
  const activeTab = ['account', 'appearance', 'spaces', 'members', 'blocks', 'ai', 'notifications', 'import'].includes(mappedActiveTab)
    ? mappedActiveTab
    : 'account';

  const [me, setMe] = useState<any>(null);
  const [members, setMembers] = useState<any[]>([]);
  const [newMemberEmail, setNewMemberEmail] = useState<string>('');
  const [newMemberName, setNewMemberName] = useState<string>('');
  const [newMemberFeishuOpenId, setNewMemberFeishuOpenId] = useState<string>('');
  const [workspaces, setWorkspaces] = useState<any[]>([]);
  const [workspaceInvitations, setWorkspaceInvitations] = useState<any[]>([]);
  const [switchingWorkspaceId, setSwitchingWorkspaceId] = useState<string | null>(null);
  const [newWorkspaceName, setNewWorkspaceName] = useState<string>('');
  const [newWorkspaceFounderFeishuOpenId, setNewWorkspaceFounderFeishuOpenId] = useState<string>('');
  const [myInvitations, setMyInvitations] = useState<any[]>([]);
  const [notif, setNotif] = useState<any>(null);
  const [deviceNotif, setDeviceNotif] = useState<NotificationPrefs>(DEFAULT_NOTIFICATION_PREFS);
  const [dndStart, setDndStart] = useState<string>('');
  const [dndEnd, setDndEnd] = useState<string>('');
  const [pushDevices, setPushDevices] = useState<any[]>([]);
  const [notifTesting, setNotifTesting] = useState<boolean>(false);
  const [jsonText, setJsonText] = useState<string>('');
  const [importBusy, setImportBusy] = useState<boolean>(false);
  const jsonFileInputRef = useRef<HTMLInputElement | null>(null);
  const customSoundInputRef = useRef<HTMLInputElement | null>(null);
  const [blockLists, setBlockLists] = useState<any[]>([]);
  const [selectedBlockId, setSelectedBlockId] = useState<string | null>(null);
  const [blockMembers, setBlockMembers] = useState<any[]>([]);
  const [blockMemberBusy, setBlockMemberBusy] = useState<boolean>(false);
  const [blockAdminUserId, setBlockAdminUserId] = useState<string>('');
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

  function roleLabel(role: string | null | undefined) {
    if (role === 'boss') return 'BOSS';
    return '员工';
  }

  function workspaceLabel(workspace: any | null | undefined) {
    if (!workspace) return '未识别';
    if (workspace.isPersonal) return `${workspace.name}（个人空间）`;
    return workspace.name;
  }

  function memberPrimaryName(member: any) {
    return member?.displayName || member?.user?.displayName || member?.user?.email || '未命名成员';
  }

  function memberMeta(member: any) {
    const parts: string[] = [];
    if (member?.displayName && member?.user?.displayName && member.displayName !== member.user.displayName) {
      parts.push(`账号昵称 ${member.user.displayName}`);
    }
    if (member?.user?.email) {
      parts.push(member.user.email);
    }
    if (member?.user?.feishuOpenId) {
      parts.push(`飞书ID ${member.user.feishuOpenId}`);
    } else {
      parts.push('未填写飞书ID');
    }
    return parts.join(' · ');
  }

  async function loadBlockMembers(listId: string) {
    try {
      const res = await api.listMembers(listId);
      const nextMembers = res.members ?? [];
      setBlockMembers(nextMembers);
      const currentAdmin = nextMembers.find((row: any) => row.role === 'editor');
      setBlockAdminUserId(currentAdmin?.user?.id ?? nextMembers[0]?.user?.id ?? '');
    } catch {
      setBlockMembers([]);
      setBlockAdminUserId('');
    }
  }

  const currentWorkspace = workspaces.find((ws: any) => ws.id === me?.workspaceId) ?? null;
  const canManageWorkspaceAi = me?.actorType === 'human' && me?.role === 'boss';
  const reminderSoundLabel = NOTIFICATION_SOUND_PRESETS.find((item) => item.id === deviceNotif.reminderSoundPreset)?.label
    ?? (deviceNotif.reminderSoundPreset === 'custom' ? (deviceNotif.customSoundName || '自定义音效') : '未设置');
  const pomodoroSoundLabel = NOTIFICATION_SOUND_PRESETS.find((item) => item.id === deviceNotif.pomodoroSoundPreset)?.label
    ?? (deviceNotif.pomodoroSoundPreset === 'custom' ? (deviceNotif.customSoundName || '自定义音效') : '未设置');
  const notificationPresetGroups: Array<{ title: string; description: string; presetIds: string[] }> = [
    { title: '木质与自然', description: '偏温和、沉稳，适合日常任务提醒。', presetIds: ['bamboo', 'wood', 'drop', 'harp'] },
    { title: '清亮与空气', description: '更通透、存在感更强，适合重要提醒。', presetIds: ['bell', 'chime', 'crystal', 'echo'] },
    { title: '节奏与低打扰', description: '适合番茄钟或低打扰办公场景。', presetIds: ['pulse', 'soft'] }
  ];

  function updateDeviceNotif(next: NotificationPrefs | ((prev: NotificationPrefs) => NotificationPrefs)) {
    setDeviceNotif((prev) => {
      const value = typeof next === 'function' ? next(prev) : next;
      persistNotificationPrefs(value);
      return value;
    });
  }

  async function playNotificationPreview(prefsOverride?: NotificationPrefs) {
    try {
      setNotifTesting(true);
      await previewNotificationSound('reminder', prefsOverride ?? deviceNotif);
    } finally {
      setNotifTesting(false);
    }
  }

  async function playPomodoroPreview(prefsOverride?: NotificationPrefs) {
    try {
      setNotifTesting(true);
      await previewNotificationSound('pomodoro', prefsOverride ?? deviceNotif);
    } finally {
      setNotifTesting(false);
    }
  }

  async function sendNotificationCardPreview() {
    try {
      const platform = await getPlatform();
      await platform.notify('Task OS 通知测试', '这是弹窗卡片通知测试，用于确认当前设备的卡片提醒样式。');
      props.toast({ kind: 'ok', message: '已发送测试卡片' });
    } catch {
      props.toast({ kind: 'error', message: '发送测试卡片失败' });
    }
  }

  async function onCustomSoundSelected(file: File | null) {
    if (!file) return;
    if (file.size > MAX_CUSTOM_SOUND_BYTES) {
      props.toast({ kind: 'error', message: '自定义音效文件过大，请控制在 1MB 以内' });
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : '';
      if (!dataUrl) {
        props.toast({ kind: 'error', message: '读取音效文件失败' });
        return;
      }
      const next = {
        ...deviceNotif,
        soundEnabled: true,
        soundPreset: 'custom' as const,
        reminderSoundPreset: 'custom' as const,
        pomodoroSoundPreset: 'custom' as const,
        customSoundDataUrl: dataUrl,
        customSoundName: file.name
      };
      updateDeviceNotif(next);
      playNotificationPreview(next).catch(() => {});
      props.toast({ kind: 'ok', message: `已载入自定义音效：${file.name}` });
    };
    reader.onerror = () => props.toast({ kind: 'error', message: '读取音效文件失败' });
    reader.readAsDataURL(file);
  }

  async function refresh() {
    const m = await api.me();
    const actor = m.actor;
    setMe(actor);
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
    if (actor?.workspaceId && actor?.role === 'boss') {
      const pending = await api.workspaceInvitations(actor.workspaceId).catch(() => ({ invitations: [] as any[] }));
      setWorkspaceInvitations(pending.invitations ?? []);
    } else {
      setWorkspaceInvitations([]);
    }
    const inv = await api.myInvitations().catch(() => ({ invitations: [] as any[] }));
    setMyInvitations(inv.invitations ?? []);
  }

  useEffect(() => {
    refresh().catch(() => {});
  }, []);

  useEffect(() => {
    setDeviceNotif(getSavedNotificationPrefs());
  }, []);

  async function switchCurrentWorkspace(workspaceId: string) {
    setSwitchingWorkspaceId(workspaceId);
    setSelectedBlockId(null);
    setBlockMembers([]);
    try {
      const result = await api.switchWorkspace(workspaceId);
      await props.onWorkspaceSwitched?.({
        actor: result.actor,
        workspace: result.workspace
      });
      await refresh();
      return result;
    } finally {
      setSwitchingWorkspaceId(null);
    }
  }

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
    if (!canManageWorkspaceAi) {
      props.toast({ kind: 'error', message: '只有当前空间的 BOSS 可以管理 AI 设置' });
      return;
    }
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
    if (!canManageWorkspaceAi) {
      props.toast({ kind: 'error', message: '只有当前空间的 BOSS 可以测试 AI 设置' });
      return;
    }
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
    appearance: '外观与主题',
    spaces: '空间管理',
    members: '成员管理',
    blocks: '区块权限',
    ai: 'AI 设置',
    notifications: '提醒与通知',
    import: '导入导出'
  };

  const renderAppearanceTab = () => (
    <>
      <div className="block">
        <div className="h2" style={{ marginBottom: '8px' }}>主题切换</div>
        <div className="muted small" style={{ marginBottom: '16px' }}>
          主题会保存到当前设备，下次打开自动恢复。当前这一步已经把全局颜色、骨架尺寸、按钮和输入框规格收敛到统一 token。
        </div>
        <div className="themeGrid">
          {APP_THEMES.map((option) => {
            const active = props.theme === option.id;
            return (
              <button
                key={option.id}
                type="button"
                className={`themeCard ${active ? 'active' : ''}`}
                onClick={() => props.onThemeChange(option.id)}
              >
                <div className="themeCardHeader">
                  <div>
                    <div className="themeCardTitle">{option.label}</div>
                    <div className="muted small">{option.description}</div>
                  </div>
                  {active ? <span className="themeCardBadge">当前</span> : null}
                </div>
                <div className={`themePreview themePreview-${option.id}`}>
                  <span />
                  <span />
                  <span />
                </div>
              </button>
            );
          })}
        </div>
      </div>

      <div className="block">
        <div className="h2" style={{ marginBottom: '8px' }}>布局规格</div>
        <div className="settingsSpecGrid">
          <div className="settingsSpecCard">
            <div className="settingsSpecTitle">四栏骨架</div>
            <div className="muted small">Topbar `64` / Rail `56` / Sidebar `220` / Inspector `380`</div>
          </div>
          <div className="settingsSpecCard">
            <div className="settingsSpecTitle">控件尺寸</div>
            <div className="muted small">标准按钮/输入框 `44`，小控件 `36`，大按钮 `48`</div>
          </div>
          <div className="settingsSpecCard">
            <div className="settingsSpecTitle">列表规格</div>
            <div className="muted small">标准行高 `56`，侧边项高度 `40`，统一圆角与留白</div>
          </div>
        </div>
      </div>
    </>
  );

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
          当前操作空间：{workspaceLabel(currentWorkspace)}。这里只保留空间级 `BOSS / 员工`；区块管理员在区块权限里单独绑定。
        </div>
        <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', marginBottom: '20px' }}>
          <input value={newMemberEmail} onChange={(e) => setNewMemberEmail(e.target.value)} placeholder="email@example.com" style={{ flex: '1 1 200px', padding: '10px 14px', borderRadius: '8px', border: '1px solid var(--stroke)' }} />
          <input value={newMemberName} onChange={(e) => setNewMemberName(e.target.value)} placeholder="display name (可选)" style={{ flex: '1 1 180px', padding: '10px 14px', borderRadius: '8px', border: '1px solid var(--stroke)' }} />
          <input value={newMemberFeishuOpenId} onChange={(e) => setNewMemberFeishuOpenId(e.target.value)} placeholder="Feishu open_id (必填)" style={{ flex: '1 1 220px', padding: '10px 14px', borderRadius: '8px', border: '1px solid var(--stroke)' }} />
          <button
            onClick={() => {
              const email = newMemberEmail.trim();
              const feishuOpenId = newMemberFeishuOpenId.trim();
              const workspaceId = me?.workspaceId;
              if (!email) {
                props.toast({ kind: 'error', message: 'Email 不能为空' });
                return;
              }
              if (!feishuOpenId) {
                props.toast({ kind: 'error', message: 'Feishu open_id 不能为空' });
                return;
              }
              if (!workspaceId) {
                props.toast({ kind: 'error', message: '当前空间未加载完成' });
                return;
              }
              api.inviteMember(workspaceId, email, newMemberName.trim() || undefined, feishuOpenId, 'employee')
                .then(() => {
                  setNewMemberEmail('');
                  setNewMemberName('');
                  setNewMemberFeishuOpenId('');
                  props.toast({ kind: 'ok', message: '邀请已发送' });
                  refresh().catch(() => {});
                })
                .catch((e) => props.toast({ kind: 'error', message: e?.error?.message ?? 'Error' }));
            }}
            disabled={!me?.workspaceId}
            style={{ padding: '10px 20px' }}
          >
            发送邀请
          </button>
        </div>
        {workspaceInvitations.length > 0 ? (
          <div className="table" style={{ marginBottom: '20px' }}>
            <div className="row" style={{ fontWeight: 600, background: 'var(--washi)', gridTemplateColumns: '1fr 140px 160px' }}>
              <div className="title" style={{ whiteSpace: 'normal', overflow: 'visible' }}>待接受邀请</div>
              <div className="meta">角色</div>
              <div className="meta">飞书 open_id</div>
            </div>
            {workspaceInvitations.map((inv: any) => (
              <div key={inv.id} className="row" style={{ gridTemplateColumns: '1fr 140px 160px' }}>
                <div className="title">{inv.displayName || inv.email}</div>
                <div className="meta">{roleLabel(inv.role)}</div>
                <div className="meta">{inv.feishuOpenId || '未填写'}</div>
              </div>
            ))}
          </div>
        ) : null}
        <div className="table">
          {members.map((m: any) => (
            <div key={m.user?.id} className="row agentRow">
              <div className="title">{memberPrimaryName(m)}</div>
              <div className="meta">{memberMeta(m)}</div>
              <select
                value={String(m.role ?? 'employee')}
                disabled={me?.role !== 'boss'}
                title={me?.role === 'boss' ? undefined : '仅 BOSS 可以发起身份切换'}
                onChange={(e) => {
                  if (me?.role !== 'boss') return;
                  const role = e.target.value;
                  proposeAndMaybeApply([{ type: 'workspace.member.update_role', userId: m.user.id, role }]).catch((err) =>
                    props.toast({ kind: 'error', message: err?.error?.message ?? 'Error' })
                  );
                }}
              >
                <option value="employee">员工</option>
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
          当前空间：{workspaceLabel(currentWorkspace)}。成员管理和区块权限都会作用在这个空间上；切换后页面会按新空间刷新。
        </div>
        <div className="table">
          {workspaces.map((ws: any) => (
            <div key={ws.id} className="row workspaceRow">
              <div className="title">{workspaceLabel(ws)}</div>
              <div className="meta">
                <span style={{ padding: '2px 8px', background: ws.role === 'boss' ? 'var(--kochiku)' : 'var(--washi)', color: ws.role === 'boss' ? 'white' : 'inherit', borderRadius: '4px', fontSize: '12px', marginRight: '8px' }}>
                  {ws.role === 'boss' ? 'BOSS' : '员工'}
                </span>
                {ws.isPersonal ? (
                  <span style={{ padding: '2px 8px', background: 'var(--washi)', borderRadius: '4px', fontSize: '12px' }}>
                    个人空间
                  </span>
                ) : null}
              </div>
              <div className="workspaceRowActions">
                {me?.workspaceId === ws.id ? (
                  <span style={{ padding: '4px 10px', borderRadius: '999px', background: 'var(--accent)', color: 'white', fontSize: '12px' }}>
                    当前空间
                  </span>
                ) : (
                  <>
                    <button
                      onClick={async () => {
                        try {
                          const result = await switchCurrentWorkspace(ws.id);
                          props.toast({ kind: 'ok', message: `已切换到空间 ${result.workspace.name}` });
                        } catch (e: any) {
                          props.toast({ kind: 'error', message: e?.error?.message ?? 'Error' });
                        }
                      }}
                      disabled={switchingWorkspaceId === ws.id}
                      style={{ minWidth: '96px', lineHeight: 1.2 }}
                    >
                      {switchingWorkspaceId === ws.id ? (
                        '切换中...'
                      ) : (
                        <span style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'center', whiteSpace: 'normal' }}>
                          <span>切换到</span>
                          <span>此空间</span>
                        </span>
                      )}
                    </button>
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
                  </>
                )}
              </div>
            </div>
          ))}
          {workspaces.length === 0 ? <div className="empty">暂无空间</div> : null}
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
                const created = await api.createWorkspace(name, founderFeishuOpenId);
                setNewWorkspaceName('');
                setNewWorkspaceFounderFeishuOpenId('');
                try {
                  await switchCurrentWorkspace(created.workspace.id);
                  props.toast({ kind: 'ok', message: '空间创建成功，已自动切换到新空间' });
                } catch (switchErr: any) {
                  props.toast({ kind: 'warn', message: switchErr?.error?.message ?? '空间已创建，请手动切换到新空间' });
                  refresh().catch(() => {});
                }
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
                  <span style={{ padding: '2px 8px', background: inv.role === 'boss' ? 'var(--kochiku)' : 'var(--washi)', color: inv.role === 'boss' ? 'white' : 'inherit', borderRadius: '4px', fontSize: '12px' }}>
                    {inv.role === 'boss' ? 'BOSS' : '员工'}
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
          当前操作空间：{workspaceLabel(currentWorkspace)}。选择一个区块来设置成员权限。BOSS/管理 可以设置权限。
        </div>
        <div className="table" style={{ marginBottom: '20px' }}>
          <div className="row" style={{ fontWeight: 600, background: 'var(--washi)', gridTemplateColumns: '1fr 100px 120px' }}>
            <div className="title" style={{ whiteSpace: 'normal', overflow: 'visible' }}>区块名称</div>
            <div className="meta">访问模式</div>
            <div className="meta">操作</div>
          </div>
          {blockLists.map((list: any) => (
            <div
              key={list.id}
              className={`row ${selectedBlockId === list.id ? 'selected' : ''}`}
              style={{ cursor: 'pointer', gridTemplateColumns: '1fr 100px 120px' }}
              onClick={async () => {
                setSelectedBlockId(list.id);
                await loadBlockMembers(list.id);
              }}
            >
              <div className="title" style={{ whiteSpace: 'normal', overflow: 'visible' }}>{list.name}</div>
              <div className="meta">
                <span style={{ padding: '2px 8px', background: list.access === 'restricted' ? 'var(--kochiku)' : 'var(--washi)', color: list.access === 'restricted' ? 'white' : 'inherit', borderRadius: '4px', fontSize: '12px' }}>
                  {list.access === 'restricted' ? '受限' : '全员可见'}
                </span>
              </div>
              <div className="meta" style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <button
                  className="small"
                  onClick={async (e) => {
                    e.stopPropagation();
                    setSelectedBlockId(list.id);
                    await loadBlockMembers(list.id);
                  }}
                >
                  绑定管理员
                </button>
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
            <div className="muted small" style={{ marginBottom: '8px' }}>管理员绑定</div>
            <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', alignItems: 'center' }}>
              <select
                value={blockAdminUserId}
                onChange={(e) => setBlockAdminUserId(e.target.value)}
                disabled={blockMemberBusy || members.length === 0}
                style={{ minWidth: '240px', padding: '8px 10px', borderRadius: '8px' }}
              >
                <option value="">选择一个成员</option>
                {members.map((m: any) => (
                  <option key={m.user?.id} value={m.user?.id}>
                    {memberPrimaryName(m)}
                    {m.role === 'boss' ? ' · BOSS' : ' · 员工'}
                  </option>
                ))}
              </select>
              <button
                className="primary"
                onClick={async () => {
                  if (!selectedBlockId || !blockAdminUserId) return;
                  try {
                    setBlockMemberBusy(true);
                    await api.setListMember(selectedBlockId, blockAdminUserId, 'editor');
                    props.toast({ kind: 'ok', message: '管理员已绑定' });
                    await loadBlockMembers(selectedBlockId);
                  } catch (e: any) {
                    props.toast({ kind: 'error', message: e?.error?.message ?? 'Error' });
                  } finally {
                    setBlockMemberBusy(false);
                  }
                }}
                disabled={blockMemberBusy || !blockAdminUserId}
              >
                绑定管理员
              </button>
            </div>
            <div className="muted small" style={{ marginTop: '8px' }}>
              绑定后该成员会在复盘页中作为该区块的直接管理员。
            </div>
            {blockMembers.some((row: any) => row.role === 'editor') ? (
              <div className="small" style={{ marginTop: '8px' }}>
                当前管理员：
                {blockMembers
                  .filter((row: any) => row.role === 'editor')
                  .map((row: any) => memberPrimaryName(row))
                  .join('、')}
              </div>
            ) : null}
          </div>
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
                      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px' }}>
                        <span>{memberPrimaryName(m)}</span>
                        <span style={{ padding: '1px 6px', background: m.role === 'boss' ? 'var(--kochiku)' : 'var(--washi)', color: m.role === 'boss' ? 'white' : 'inherit', borderRadius: '4px', fontSize: '10px' }}>
                          {m.role === 'boss' ? 'BOSS' : '员工'}
                        </span>
                      </div>
                      <div className="meta" style={{ textAlign: 'left', marginTop: '4px' }}>{memberMeta(m)}</div>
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
                          <option value="editor">管理员</option>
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
      <div className="block notificationShell">
        <div className="notificationHero">
          <div className="notificationHeroIntro">
            <div className="notificationEyebrow">Current Selection</div>
            <div className="h2" style={{ marginBottom: '6px' }}>Auditory Serenity</div>
            <div className="muted small">管理当前设备的声音提醒与通知卡片。任务提醒和番茄钟可以分开配置，不再混成一个普通设置表单。</div>
          </div>
          <div className="notificationCurrentCard">
            <div className="notificationCurrentHeader">
              <div>
                <div className="notificationCurrentLabel">任务提醒</div>
                <div className="notificationCurrentTitle">{reminderSoundLabel}</div>
              </div>
              <div className="notificationChipGroup">
                <span className={`notificationChip ${deviceNotif.soundEnabled ? 'active' : ''}`}>声音通知</span>
                <span className={`notificationChip ${deviceNotif.cardEnabled ? 'active' : ''}`}>卡片通知</span>
              </div>
            </div>
            <div className="notificationCurrentFooter">
              <div className="notificationMiniStat">
                <span className="notificationMiniLabel">番茄钟</span>
                <strong>{pomodoroSoundLabel}</strong>
              </div>
              <div className="notificationMiniStat">
                <span className="notificationMiniLabel">音量</span>
                <strong>{Math.round(deviceNotif.soundVolume * 100)}%</strong>
              </div>
            </div>
          </div>
        </div>

        <div className="notificationLayout">
          <div className="notificationColumn">
            <div className="notificationPanel">
              <div className="notificationPanelHeader">
                <div>
                  <div className="notificationSectionTitle">提醒开关</div>
                  <div className="notificationSectionDesc">决定当前设备收到提醒时，是播声音、弹卡片，还是两者都启用。</div>
                </div>
              </div>
              <div className="notificationToggleGrid">
                <label className="notificationToggleCard">
                  <div className="notificationToggleControl">
                    <input
                      type="checkbox"
                      checked={deviceNotif.soundEnabled}
                      onChange={(e) => updateDeviceNotif((prev) => ({ ...prev, soundEnabled: e.target.checked }))}
                    />
                  </div>
                  <div>
                    <div className="notificationSectionTitle">声音通知</div>
                    <div className="notificationSectionDesc">提醒触发时播放音效。</div>
                  </div>
                </label>
                <label className="notificationToggleCard">
                  <div className="notificationToggleControl">
                    <input
                      type="checkbox"
                      checked={deviceNotif.cardEnabled}
                      onChange={(e) => updateDeviceNotif((prev) => ({ ...prev, cardEnabled: e.target.checked }))}
                    />
                  </div>
                  <div>
                    <div className="notificationSectionTitle">弹窗卡片通知</div>
                    <div className="notificationSectionDesc">提醒触发时弹出系统通知卡片。</div>
                  </div>
                </label>
              </div>
            </div>

            <div className="notificationPanel">
              <div className="notificationPanelHeader">
                <div>
                  <div className="notificationSectionTitle">高级控制</div>
                  <div className="notificationSectionDesc">把音量、任务提醒和番茄钟拆开配置，界面上直接看到当前状态。</div>
                </div>
              </div>
              <div className="notificationControlGrid">
                <div className="notificationControlCard">
                  <div className="notificationSectionTitle">通知音量</div>
                  <div className="notificationSectionDesc">当前音量：{Math.round(deviceNotif.soundVolume * 100)}%</div>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    step={5}
                    value={Math.round(deviceNotif.soundVolume * 100)}
                    onChange={(e) => updateDeviceNotif((prev) => ({ ...prev, soundVolume: Number(e.target.value) / 100 }))}
                  />
                </div>
                <div className="notificationControlCard">
                  <div className="notificationSectionTitle">任务提醒音效</div>
                  <div className="notificationSectionDesc">当前：{reminderSoundLabel}</div>
                  <button type="button" className="small" disabled={notifTesting} onClick={() => playNotificationPreview().catch(() => {})}>
                    {notifTesting ? '试听中...' : '试听任务提醒'}
                  </button>
                </div>
                <div className="notificationControlCard">
                  <div className="notificationSectionTitle">番茄钟音效</div>
                  <div className="notificationSectionDesc">当前：{pomodoroSoundLabel}</div>
                  <button type="button" className="small" disabled={notifTesting} onClick={() => playPomodoroPreview().catch(() => {})}>
                    {notifTesting ? '试听中...' : '试听番茄钟'}
                  </button>
                </div>
                <div className="notificationControlCard">
                  <div className="notificationSectionTitle">通知测试卡片</div>
                  <div className="notificationSectionDesc">单独验证系统弹窗通知是否正常出现。</div>
                  <button type="button" className="small" disabled={!deviceNotif.cardEnabled} onClick={() => sendNotificationCardPreview().catch(() => {})}>
                    发送测试卡片
                  </button>
                </div>
              </div>
            </div>

            <div className="notificationPanel">
              <div className="notificationPanelHeader">
                <div>
                  <div className="notificationSectionTitle">自定义音效</div>
                  <div className="notificationSectionDesc">支持上传 1MB 内的短音频。上传后会同时作为任务提醒和番茄钟的当前自定义音效。</div>
                </div>
              </div>
              <div className="notificationCustomCard">
                <div>
                  <div className="notificationSectionTitle">当前文件</div>
                  <div className="notificationSectionDesc">{deviceNotif.soundPreset === 'custom' ? (deviceNotif.customSoundName || '已启用自定义音效') : '未启用'}</div>
                </div>
                <div className="notificationActionRow">
                  <button type="button" onClick={() => customSoundInputRef.current?.click()}>
                    选择音效文件
                  </button>
                  <button
                    type="button"
                    className="small"
                    disabled={notifTesting || (!deviceNotif.soundEnabled && !deviceNotif.customSoundDataUrl)}
                    onClick={() => playNotificationPreview().catch(() => {})}
                  >
                    {notifTesting ? '试听中...' : '试听自定义'}
                  </button>
                  {deviceNotif.soundPreset === 'custom' && deviceNotif.customSoundDataUrl ? (
                    <button
                      type="button"
                      className="small"
                      onClick={() =>
                        updateDeviceNotif((prev) => ({
                          ...prev,
                          soundPreset: 'bamboo',
                          reminderSoundPreset: 'bamboo',
                          pomodoroSoundPreset: 'harp',
                          customSoundDataUrl: undefined,
                          customSoundName: undefined
                        }))
                      }
                    >
                      清除自定义音效
                    </button>
                  ) : null}
                </div>
                <input
                  ref={customSoundInputRef}
                  type="file"
                  accept="audio/*,.mp3,.wav,.ogg,.m4a"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    onCustomSoundSelected(e.target.files?.[0] ?? null).catch(() => {});
                    e.currentTarget.value = '';
                  }}
                />
                <div className="muted small">支持 10 个预设音效，也支持上传自定义短音频。建议使用 1MB 内的 mp3、wav、ogg 或 m4a。</div>
              </div>
            </div>
          </div>

          <div className="notificationColumn">
            {notificationPresetGroups.map((group) => (
              <div key={group.title} className="notificationPanel">
                <div className="notificationPanelHeader">
                  <div>
                    <div className="notificationSectionTitle">{group.title}</div>
                    <div className="notificationSectionDesc">{group.description}</div>
                  </div>
                </div>
                <div className="notificationPresetList">
                  {NOTIFICATION_SOUND_PRESETS.filter((preset) => group.presetIds.includes(preset.id)).map((preset) => {
                    const reminderActive = deviceNotif.reminderSoundPreset === preset.id;
                    const pomodoroActive = deviceNotif.pomodoroSoundPreset === preset.id;
                    const active = reminderActive || pomodoroActive;
                    return (
                      <div key={preset.id} className={`notificationPresetCard ${active ? 'active' : ''}`}>
                        <div className="notificationPresetVisual">
                          <div className="notificationPresetIcon">{preset.label.slice(0, 1)}</div>
                          <div>
                            <div className="notificationPresetTitle">{preset.label}</div>
                            <div className="notificationPresetDesc">{preset.description}</div>
                            <div className="notificationPresetSample">{preset.sampleLabel}</div>
                          </div>
                        </div>
                        <div className="notificationChipGroup">
                          {reminderActive ? <span className="notificationChip active">任务提醒</span> : null}
                          {pomodoroActive ? <span className="notificationChip dark">番茄钟</span> : null}
                        </div>
                        <div className="notificationActionRow">
                          <button
                            type="button"
                            className="small"
                            disabled={notifTesting}
                            onClick={() => {
                              const next = { ...deviceNotif, reminderSoundPreset: preset.id, soundEnabled: true };
                              playNotificationPreview(next).catch(() => {});
                            }}
                          >
                            {notifTesting ? '试听中...' : '试听提醒'}
                          </button>
                          <button
                            type="button"
                            className="small"
                            disabled={notifTesting}
                            onClick={() => {
                              const next = { ...deviceNotif, pomodoroSoundPreset: preset.id, soundEnabled: true };
                              playPomodoroPreview(next).catch(() => {});
                            }}
                          >
                            {notifTesting ? '试听中...' : '试听番茄钟'}
                          </button>
                          {!reminderActive ? (
                            <button
                              type="button"
                              className="small"
                              onClick={() => {
                                const next = { ...deviceNotif, soundPreset: preset.id, reminderSoundPreset: preset.id, soundEnabled: true };
                                updateDeviceNotif(next);
                                props.toast({ kind: 'ok', message: `任务提醒已切换为 ${preset.label}` });
                              }}
                            >
                              设为任务提醒
                            </button>
                          ) : null}
                          {!pomodoroActive ? (
                            <button
                              type="button"
                              className="small"
                              onClick={() => {
                                const next = { ...deviceNotif, pomodoroSoundPreset: preset.id, soundEnabled: true };
                                updateDeviceNotif(next);
                                props.toast({ kind: 'ok', message: `番茄钟已切换为 ${preset.label}` });
                              }}
                            >
                              设为番茄钟
                            </button>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="block notificationPanel" style={{ marginTop: '24px' }}>
        <div className="notificationPanelHeader">
          <div>
            <div className="notificationSectionTitle">通知渠道</div>
            <div className="notificationSectionDesc">配置邮件/推送渠道、免打扰时段。推送目标变更仍需策略审批。</div>
          </div>
        </div>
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
    const readonlyStyle = !canManageWorkspaceAi ? { opacity: 0.72, pointerEvents: 'none' as const } : undefined;

    return (
      <>
        <div className="block">
          <div className="h2" style={{ marginBottom: '8px' }}>AI 模型配置</div>
          <div className="muted small" style={{ marginBottom: '16px' }}>当前空间统一使用同一套 AI 配置，所有 AI 消耗由空间侧统一承担。</div>

          <div style={{ marginBottom: '16px', padding: '12px 14px', borderRadius: '10px', border: '1px solid var(--washi-dark)', background: 'rgba(255,255,255,0.45)', lineHeight: 1.7 }}>
            <div style={{ fontWeight: 600, marginBottom: '4px' }}>当前空间：{workspaceLabel(currentWorkspace)}</div>
            <div className="muted small">员工和管理使用空间 AI 功能时，不会单独使用个人 API Key。</div>
            <div className="muted small">当前版本按空间 `BOSS` 统一管理 AI 配置与消耗。</div>
            {!canManageWorkspaceAi ? <div className="muted small" style={{ marginTop: '6px', color: 'var(--danger)' }}>你当前是只读状态，仅可使用空间 AI，不能修改配置。</div> : null}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '20px', padding: '12px 16px', background: 'var(--washi)', borderRadius: '8px', ...readonlyStyle }}>
            <span style={{ flex: 1 }}>启用 AI 功能</span>
            <button
              onClick={() => setAiEnabled(!aiEnabled)}
              disabled={!canManageWorkspaceAi}
              style={{ padding: '8px 16px', borderRadius: '20px', border: 'none', background: aiEnabled ? 'var(--accent)' : 'var(--washi-dark)', color: aiEnabled ? '#fff' : 'var(--ink-medium)', cursor: 'pointer', fontWeight: 500 }}
            >
              {aiEnabled ? '已启用' : '已禁用'}
            </button>
          </div>

          <div style={{ marginBottom: '16px', maxWidth: '400px', ...readonlyStyle }}>
            <label style={{ display: 'block', marginBottom: '6px', fontWeight: 500 }}>模型提供商</label>
            <div ref={aiProviderRef} style={{ position: 'relative' }}>
              <button
                disabled={!canManageWorkspaceAi}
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

          <div style={{ marginBottom: '16px', maxWidth: '500px', ...readonlyStyle }}>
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
              disabled={!canManageWorkspaceAi}
              onChange={(e) => setAiModel(e.target.value)}
              placeholder={models.length > 0 ? '或输入自定义模型名称' : '例如: kimi-latest, gpt-4o'}
              style={{ width: '100%', padding: '10px 14px', borderRadius: '8px', border: '1px solid var(--washi-dark)', background: 'var(--washi)', color: 'var(--text)', fontSize: '14px' }}
            />
            {aiModel ? <div className="muted small" style={{ marginTop: '4px' }}>当前模型: {aiModel}</div> : null}
          </div>

          <div style={{ marginBottom: '16px', maxWidth: '500px', ...readonlyStyle }}>
            <label style={{ display: 'block', marginBottom: '6px', fontWeight: 500 }}>API 地址</label>
            <input
              type="text"
              value={aiBaseUrl}
              disabled={!canManageWorkspaceAi}
              onChange={(e) => setAiBaseUrl(e.target.value)}
              placeholder={defaultUrl || 'https://api.example.com/v1'}
              style={{ width: '100%', padding: '10px 14px', borderRadius: '8px', border: '1px solid var(--washi-dark)', background: 'var(--washi)', color: 'var(--text)' }}
            />
            {defaultUrl ? <div className="muted small" style={{ marginTop: '4px' }}>默认: {defaultUrl}</div> : null}
          </div>

          <div style={{ marginBottom: '20px', maxWidth: '500px', ...readonlyStyle }}>
            <label style={{ display: 'block', marginBottom: '6px', fontWeight: 500 }}>
              API Key
              {aiHasApiKey && !aiApiKey ? <span style={{ color: 'var(--accent)', marginLeft: '8px' }}>● 已设置</span> : null}
            </label>
            <div style={{ display: 'flex', gap: '8px' }}>
              <input
                type={aiShowApiKey ? 'text' : 'password'}
                value={aiApiKey}
                disabled={!canManageWorkspaceAi}
                onChange={(e) => setAiApiKey(e.target.value)}
                placeholder={aiHasApiKey ? '输入新的 API Key 以更新' : '输入 API Key'}
                style={{ flex: 1, padding: '10px 14px', borderRadius: '8px', border: '1px solid var(--washi-dark)', background: 'var(--washi)', color: 'var(--text)' }}
              />
              <button disabled={!canManageWorkspaceAi} onClick={() => setAiShowApiKey(!aiShowApiKey)} style={{ padding: '10px 12px', borderRadius: '8px', border: '1px solid var(--washi-dark)', background: 'var(--washi)', cursor: 'pointer' }}>
                {aiShowApiKey ? '🙈' : '👁️'}
              </button>
            </div>
            <div className="muted small" style={{ marginTop: '4px' }}>API Key 将被加密存储</div>
          </div>

          <div style={{ display: 'flex', gap: '12px' }}>
            <button
              onClick={() => testAiConnection().catch(() => {})}
              disabled={aiTesting || !canManageWorkspaceAi}
              style={{ padding: '10px 20px', borderRadius: '8px', border: '1px solid var(--ink-deep)', background: 'var(--washi)', color: 'var(--ink-deep)', cursor: aiTesting ? 'wait' : 'pointer', opacity: aiTesting ? 0.6 : 1 }}
            >
              {aiTesting ? '测试中...' : '🔍 测试连接'}
            </button>
            <button
              onClick={() => saveAiSettings().catch(() => {})}
              disabled={aiSaving || !canManageWorkspaceAi}
              style={{ padding: '10px 20px', borderRadius: '8px', border: 'none', background: 'var(--ink-deep)', color: '#fff', cursor: aiSaving ? 'wait' : 'pointer', opacity: aiSaving ? 0.6 : 1 }}
            >
              {aiSaving ? '保存中...' : '💾 保存设置'}
            </button>
          </div>
        </div>

        <div className="block" style={{ marginTop: '24px' }}>
          <div className="h2" style={{ marginBottom: '12px' }}>使用说明</div>
          <div style={{ fontSize: '14px', lineHeight: 1.7, color: 'var(--ink-medium)' }}>
            <p style={{ marginBottom: '8px' }}>1. 当前空间只维护一套统一的 AI 配置</p>
            <p style={{ marginBottom: '8px' }}>2. 由空间 BOSS 负责填写 API Key 与模型参数</p>
            <p style={{ marginBottom: '8px' }}>3. 员工和管理成员调用 AI 时复用这套空间配置</p>
            <p style={{ marginBottom: '8px' }}>4. 这样 AI 消耗会集中在空间侧，不会分散到员工个人</p>
            <p style={{ marginTop: '16px' }}><strong>支持的功能：</strong>收集箱一键整理、智能任务分配建议、AI 周复盘</p>
          </div>
        </div>
      </>
    );
  };

  const renderContent = () => {
    switch (activeTab) {
      case 'account': return renderAccountTab();
      case 'appearance': return renderAppearanceTab();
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
