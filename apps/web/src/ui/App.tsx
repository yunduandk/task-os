import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link, NavLink, Navigate, Route, Routes, useNavigate, useLocation } from 'react-router-dom';
import { api, auth, createEventSource, getApiBase, getToken, setToken } from '../api/client';
import { localfirst } from '../localfirst/localfirst';
import { useToasts, Toast } from '../hooks/useToasts';
import { LoginPage } from '../components/LoginPage';
import { isDesktop as isDesktopRuntime } from '../platform';
import { ReviewPage } from './pages/ReviewPage';
import { AgentCollaborationPage } from './pages/AgentCollaborationPage';
import { SettingsPage } from './pages/SettingsPage';
import { CalendarPage } from './pages/CalendarPage';
import { Inspector } from './inspectors/Inspector';
import { ListsPage } from './pages/ListsPage';
import { TodayPage } from './pages/TodayPage';
import { UpcomingPage } from './pages/UpcomingPage';
import {
  checkDesktopFocusSessionAlerts,
  handleDesktopServerEventAlert,
  installDesktopAlertAudioUnlock
} from '../desktop/alerts';

export default function App() {
  const nav = useNavigate();
  const { toasts, push } = useToasts();

  // Auth state
  const [checkingAuth, setCheckingAuth] = useState(true);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);

  const [token, setTokenState] = useState(getToken());
  const [lfEnabled, setLfEnabled] = useState<boolean>(true);
  const [lfOnline, setLfOnline] = useState<boolean>(() => (typeof navigator !== 'undefined' ? navigator.onLine : true));
  const [pendingBadge, setPendingBadge] = useState<number>(0);
  const [conflictsBadge, setConflictsBadge] = useState<number>(0);
  const [lists, setLists] = useState<any[]>([]);
  const [inboxListId, setInboxListId] = useState<string | null>(null);
  const [selectedListId, setSelectedListId] = useState<string | null>(null);
  const hasInitializedList = useRef(false);
  const sseStopRef = useRef<(() => void) | null>(null);
  const [selected, setSelected] = useState<any>(null);
  const [approvalsBadge, setApprovalsBadge] = useState<number>(0);
  const [smartVis, setSmartVis] = useState<{ showCompleted: boolean; showTrash: boolean }>({
    showCompleted: true,
    showTrash: true
  });
  const [newListName, setNewListName] = useState('');
  const [lastEvent, setLastEvent] = useState<{ id: number; type: string; data: any } | null>(null);
  const [settingsTabState, setSettingsTabState] = useState<string>('account');

  // Smart filter state: which smart list filter is active
  const [smartFilter, setSmartFilter] = useState<'all' | 'incomplete' | 'today' | 'tomorrow' | 'next7'>('all');

  // Search state
  const [searchActive, setSearchActive] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchType, setSearchType] = useState<'tasks' | 'lists' | 'approvals' | 'agent-runs'>('tasks');
  const [searchStatus, setSearchStatus] = useState<'todo' | 'done' | 'trash'>('todo');

  // Rail tooltip state
  const [railTooltip, setRailTooltip] = useState<{ visible: boolean; text: string; top: number }>({
    visible: false,
    text: '',
    top: 0
  });
  const startupCheckedRef = useRef(false);
  const connectivityWarnedRef = useRef(false);
  const tokenInvalidWarnedRef = useRef(false);
  const uiRefreshInFlightRef = useRef(false);
  const uiRefreshQueuedRef = useRef(false);
  const uiRefreshTimerRef = useRef<number | null>(null);
  const uiRefreshLastRunRef = useRef(0);

  useEffect(() => {
    installDesktopAlertAudioUnlock();
  }, []);

  // Check auth status on mount
  useEffect(() => {
    if (startupCheckedRef.current) return;
    startupCheckedRef.current = true;

    async function checkAuth() {
      let desktopTokenInvalid = false;
      const desktop = isDesktopRuntime();

      try {
        // Desktop first-start connectivity check
        if (desktop) {
          try {
            await api.health();
          } catch {
            if (!connectivityWarnedRef.current) {
              connectivityWarnedRef.current = true;
              push({ kind: 'warn', message: '无法连接服务器，请检查网络或代理设置。' });
            }
          }
        }

        // First check if we have a valid localStorage token (legacy support)
        // Skip the 'cookie-auth' placeholder - it's not a real token
        const localToken = getToken();
        if (desktop && localToken && localToken !== 'cookie-auth') {
          // Desktop only: retain legacy token login path.
          try {
            await auth.login(localToken);
          } catch {
            desktopTokenInvalid = true;
            await auth.logout();
            setTokenState('');
          }
        } else if (!desktop && localToken && localToken !== 'cookie-auth') {
          // Web uses cookie auth; purge stale bearer token from old builds.
          localStorage.removeItem('task_os_token');
          setTokenState('');
        }

        // Check if we're authenticated via cookie
        const result = await auth.me();
        if (result?.actor) {
          setIsAuthenticated(true);
          setCurrentUserId(result.actor.actorId ?? null);
          if (desktop) {
            setTokenState(getToken() || '');
          } else {
            // Web keeps only a placeholder for legacy token-state checks.
            if (getToken() && getToken() !== 'cookie-auth') {
              localStorage.removeItem('task_os_token');
            }
            setToken('cookie-auth');
            setTokenState('cookie-auth');
          }
        } else {
          setIsAuthenticated(false);
          setCurrentUserId(null);
          // Desktop: token exists but me() failed means token is invalid.
          if (desktop && localToken && localToken !== 'cookie-auth') {
            desktopTokenInvalid = true;
            await auth.logout();
            setTokenState('');
          }
          // Web auth failed: clear any local auth marker.
          if (!desktop) {
            localStorage.removeItem('task_os_token');
            setTokenState('');
          }
        }
      } catch {
        setIsAuthenticated(false);
        setCurrentUserId(null);
      } finally {
        if (desktopTokenInvalid && !tokenInvalidWarnedRef.current) {
          tokenInvalidWarnedRef.current = true;
          push({ kind: 'warn', message: '登录已过期，请重新登录。' });
        }
        setCheckingAuth(false);
      }
    }
    checkAuth();
  }, []);

  // Handle successful login
  const handleLoginSuccess = async () => {
    setIsAuthenticated(true);
    // Fetch user info and set token state for legacy compatibility
    try {
      const result = await auth.me();
      if (result?.actor) {
        setCurrentUserId(result.actor.actorId ?? null);
        if (isDesktopRuntime()) {
          setTokenState(getToken() || '');
        } else {
          // Set a placeholder token to satisfy legacy checks
          setTokenState('cookie-auth');
        }
      }
    } catch {
      // ignore
    }
    nav('/lists');
  };

  async function refreshLfBadges() {
    if (!lfEnabled) {
      setPendingBadge(0);
      setConflictsBadge(0);
      return;
    }
    try {
      await localfirst.open();
      const [p, c] = await Promise.all([localfirst.pendingCount(), localfirst.conflictCount()]);
      setPendingBadge(p);
      setConflictsBadge(c);
    } catch {
      // ignore
    }
  }

  async function applyToLocalDbFromEvent(ev: { id: number; type: string; data: any }) {
    if (!lfEnabled) return;
    try {
      await localfirst.open();
      await localfirst.applyEventToEntityStore(ev.type, ev.data);
      await localfirst.kvSet('sync_cursor', ev.id);
      await refreshLfBadges();
    } catch {
      // ignore
    }
  }

  async function catchUpFromFeed() {
    if (!lfEnabled) return;
    if (!token) return;
    if (!lfOnline) return;

    try {
      await localfirst.open();
      const startCursor = (await localfirst.kvGet<number>('sync_cursor')) ?? 0;
      let cursor = typeof startCursor === 'number' && Number.isFinite(startCursor) ? startCursor : 0;

      for (let i = 0; i < 20; i++) {
        const out = await api.syncFeed({ cursor, limit: 200 });
        for (const e of out.events ?? []) {
          await localfirst.applyEventToEntityStore(e.event_type, e.payload);
        }
        cursor = out.next_cursor ?? cursor;
        await localfirst.kvSet('sync_cursor', cursor);

        const last = (out.events ?? [])[out.events.length - 1];
        if (last) setLastEvent({ id: last.id, type: last.event_type, data: last.payload });

        if (!out.has_more) break;
      }
    } catch {
      // ignore
    } finally {
      await refreshLfBadges();
    }
  }

  async function flushPending() {
    if (!lfEnabled) return;
    if (!token) return;
    if (!lfOnline) return;

    try {
      await localfirst.open();
      const rows = await localfirst.pendingList(20);
      if (!rows.length) return;

      const byKey = new Map<string, any>();
      for (const r of rows) byKey.set(r.idempotency_key, r);

      const out = await api.syncPush({
        auto_apply: true,
        entries: rows.map((r) => ({ idempotency_key: r.idempotency_key, operations: r.operations }))
      });

      for (const res of out.results ?? []) {
        const row = byKey.get(res.idempotency_key);
        if (!row?.id) continue;

        if (res.error) {
          await localfirst.conflictAdd({
            createdAt: Date.now(),
            idempotency_key: res.idempotency_key,
            operations: row.operations,
            error: res.error as any
          });
          await localfirst.pendingDelete(row.id);
          continue;
        }

        await localfirst.pendingDelete(row.id);
      }
    } catch {
      // ignore
    } finally {
      await refreshLfBadges();
    }
  }

  async function refreshLists() {
    try {
      const data = await api.lists();
      setLists(data.lists);
      const inbox = data.lists.find((l) => l.name === 'Inbox') ?? null;
      setInboxListId(inbox?.id ?? null);
      // 只在初始加载时自动选择列表，避免在智能清单视图中自动跳转
      if (!hasInitializedList.current && !selectedListId) {
        hasInitializedList.current = true;
        setSelectedListId((inbox?.id ?? data.lists[0]?.id) ?? null);
      }

      if (lfEnabled) {
        await localfirst.open();
        for (const l of data.lists ?? []) {
          if (l?.id) await localfirst.entityPut('list', l.id, l);
        }
      }
    } catch {
      if (!lfEnabled) throw new Error('lists fetch failed');
      await localfirst.open();
      const cached = await localfirst.entitiesByType('list');
      setLists(cached);
      const inbox = cached.find((l: any) => l.name === 'Inbox') ?? null;
      setInboxListId(inbox?.id ?? null);
      // 只在初始加载时自动选择列表，避免在智能清单视图中自动跳转
      if (!hasInitializedList.current && !selectedListId) {
        hasInitializedList.current = true;
        setSelectedListId((inbox?.id ?? cached[0]?.id) ?? null);
      }
    }
  }

  async function refreshApprovalsBadge() {
    const data = await api.approvals('pending');
    setApprovalsBadge(data.approvals.length);
  }

  async function refreshSmartVisibility() {
    // MVP show/hide strategy:
    // - Completed/Trash only show when they have content.
    const done = await api.tasks({ status: 'done', limit: 1 });
    const trash = await api.tasks({ only_deleted: true, limit: 1 });
    setSmartVis({
      showCompleted: (done.tasks ?? []).length > 0,
      showTrash: (trash.tasks ?? []).length > 0
    });
  }

  async function runUiRefreshNow() {
    if (!isAuthenticated) return;
    if (uiRefreshInFlightRef.current) {
      uiRefreshQueuedRef.current = true;
      return;
    }
    uiRefreshInFlightRef.current = true;
    try {
      await Promise.allSettled([
        refreshLists(),
        refreshApprovalsBadge(),
        refreshSmartVisibility()
      ]);
    } finally {
      uiRefreshInFlightRef.current = false;
      if (uiRefreshQueuedRef.current) {
        uiRefreshQueuedRef.current = false;
        scheduleUiRefresh(800);
      }
    }
  }

  function scheduleUiRefresh(minDelayMs = 250) {
    if (!isAuthenticated) return;
    const elapsed = Date.now() - uiRefreshLastRunRef.current;
    const coolDownMs = 1200;
    const delay = Math.max(minDelayMs, elapsed < coolDownMs ? coolDownMs - elapsed : 0);
    if (uiRefreshTimerRef.current !== null) {
      window.clearTimeout(uiRefreshTimerRef.current);
    }
    uiRefreshTimerRef.current = window.setTimeout(() => {
      uiRefreshTimerRef.current = null;
      uiRefreshLastRunRef.current = Date.now();
      runUiRefreshNow().catch(() => {});
    }, delay);
  }

  useEffect(() => {
    if (!isAuthenticated) {
      if (uiRefreshTimerRef.current !== null) {
        window.clearTimeout(uiRefreshTimerRef.current);
        uiRefreshTimerRef.current = null;
      }
      return;
    }
    scheduleUiRefresh(0);
    refreshLfBadges().catch(() => {});
  }, [isAuthenticated]);

  useEffect(() => {
    return () => {
      if (uiRefreshTimerRef.current !== null) {
        window.clearTimeout(uiRefreshTimerRef.current);
        uiRefreshTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!isAuthenticated) {
      sseStopRef.current?.();
      sseStopRef.current = null;
      return;
    }

    const stop = createEventSource({
      onEvent: (ev) => {
        setLastEvent(ev);
        applyToLocalDbFromEvent(ev).catch(() => {});
        handleDesktopServerEventAlert(ev).catch(() => {});
        if (
          ev.type.startsWith('task.') ||
          ev.type.startsWith('list.') ||
          ev.type.startsWith('approval.') ||
          ev.type === 'changeset.proposed' ||
          ev.type === 'changeset.applied'
        ) {
          scheduleUiRefresh(300);
        }
      }
    });
    sseStopRef.current = stop;

    return () => {
      stop();
      sseStopRef.current = null;
    };
  }, [isAuthenticated]);

  useEffect(() => {
    const onUp = () => setLfOnline(true);
    const onDown = () => setLfOnline(false);
    window.addEventListener('online', onUp);
    window.addEventListener('offline', onDown);
    return () => {
      window.removeEventListener('online', onUp);
      window.removeEventListener('offline', onDown);
    };
  }, []);

  useEffect(() => {
    if (!isAuthenticated) return;
    if (!lfEnabled) return;

    localfirst.open().then(() => {
      catchUpFromFeed().catch(() => {});
      refreshLfBadges().catch(() => {});
    }).catch(() => {});

    const t1 = window.setInterval(() => {
      catchUpFromFeed().catch(() => {});
    }, 4000);
    const t2 = window.setInterval(() => {
      flushPending().catch(() => {});
    }, 4000);

    return () => {
      window.clearInterval(t1);
      window.clearInterval(t2);
    };
  }, [isAuthenticated, lfEnabled, lfOnline]);

  // 获取当前路由，用于判断显示哪个 Sidebar
  const location = useLocation();
  const currentPath = location.pathname;
  const isReviewRoute = currentPath.startsWith('/review');

  useEffect(() => {
    if (currentPath !== '/settings') return;
    const fromSearch = new URLSearchParams(location.search).get('tab');
    const raw = fromSearch || location.hash.slice(1) || 'account';
    const mapped = raw === 'localfirst' || raw === 'sync' ? 'import' : raw;
    const allowed = ['account', 'spaces', 'members', 'blocks', 'ai', 'notifications', 'import'];
    setSettingsTabState(allowed.includes(mapped) ? mapped : 'account');
  }, [currentPath, location.search, location.hash]);

  // 每次访问页面时自动做一次本地/云端同步（仅在已登录 + 在线 + 本地优先启用时）。
  useEffect(() => {
    if (!isAuthenticated || !lfEnabled || !lfOnline) return;
    catchUpFromFeed().catch(() => {});
    flushPending().catch(() => {});
  }, [isAuthenticated, lfEnabled, lfOnline, currentPath, location.search, location.hash]);

  useEffect(() => {
    if (!isAuthenticated || !isDesktopRuntime()) return;

    checkDesktopFocusSessionAlerts().catch(() => {});
    const timer = window.setInterval(() => {
      checkDesktopFocusSessionAlerts().catch(() => {});
    }, 15000);

    return () => {
      window.clearInterval(timer);
    };
  }, [isAuthenticated]);

  useEffect(() => {
    if (!isReviewRoute) return;
    const prevHtmlOverflow = document.documentElement.style.overflow;
    const prevBodyOverflow = document.body.style.overflow;
    document.documentElement.style.overflow = 'hidden';
    document.body.style.overflow = 'hidden';
    return () => {
      document.documentElement.style.overflow = prevHtmlOverflow;
      document.body.style.overflow = prevBodyOverflow;
    };
  }, [isReviewRoute]);

  // 路由切换时清除选中状态，避免 inspector 一直显示
  useEffect(() => {
    setSelected(null);
  }, [currentPath]);

  // 根据当前路由渲染对应的 Sidebar 内容
  function SidebarContent() {
    // 清单页显示智能清单 + 用户清单 + 收集箱
    if (currentPath === '/lists') {
      return (
        <aside className="sidebar">
          {/* 智能清单 - 点击显示所有任务 */}
          <button
            className={smartFilter === 'all' && !selectedListId ? 'sideItem active' : 'sideItem'}
            onClick={() => {
              setSmartFilter('all');
              setSelectedListId(null);
            }}
            style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 500 }}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M12 2L2 7l10 5 10-5-10-5z"/>
              <path d="M2 17l10 5 10-5"/>
              <path d="M2 12l10 5 10-5"/>
            </svg>
            智能清单
          </button>

          <button
            className={smartFilter === 'incomplete' && !selectedListId ? 'sideItem active' : 'sideItem'}
            onClick={() => {
              setSmartFilter('incomplete');
              setSelectedListId(null);
              nav('/lists');
            }}
            style={{ display: 'flex', alignItems: 'center', gap: '8px' }}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
              <circle cx="12" cy="12" r="9"/>
              <path d="M9 12l2 2 4-4"/>
            </svg>
            未完成
          </button>

          <button
            className={smartFilter === 'today' && !selectedListId ? 'sideItem active' : 'sideItem'}
            onClick={() => {
              setSmartFilter('today');
              setSelectedListId(null);
              nav('/lists');
            }}
            style={{ display: 'flex', alignItems: 'center', gap: '8px' }}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" stroke="none">
              <circle cx="12" cy="12" r="8"/>
            </svg>
            今天
          </button>
          <button
            className={smartFilter === 'tomorrow' && !selectedListId ? 'sideItem active' : 'sideItem'}
            onClick={() => {
              setSmartFilter('tomorrow');
              setSelectedListId(null);
              nav('/lists');
            }}
            style={{ display: 'flex', alignItems: 'center', gap: '8px' }}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
              <circle cx="12" cy="12" r="9"/>
              <path d="M12 8v4l3 3"/>
            </svg>
            明天
          </button>
          <button
            className={smartFilter === 'next7' && !selectedListId ? 'sideItem active' : 'sideItem'}
            onClick={() => {
              setSmartFilter('next7');
              setSelectedListId(null);
              nav('/lists');
            }}
            style={{ display: 'flex', alignItems: 'center', gap: '8px' }}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
              <rect x="3" y="4" width="18" height="16" rx="2"/>
              <path d="M8 2v4M16 2v4M3 10h18"/>
              <path d="M7 14h2M7 18h2M12 14h2M12 18h2M17 14h2M17 18h2" strokeWidth="1"/>
            </svg>
            最近 7 天
          </button>

          <div className="sideItem" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontWeight: 500, marginTop: '64px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                <path d="M3 6h7l2 3h9v11H3V6z"/>
                <path d="M3 6v13h18V9h-9l-2-3H3z"/>
              </svg>
              区块
            </div>
            <button
              className="ghost"
              style={{ padding: '4px', fontSize: '16px', lineHeight: 1 }}
              onClick={(e) => {
                e.stopPropagation();
                const v = prompt('区块名称');
                if (!v || !v.trim()) return;
                const name = v.trim();
                const idem = `ui_${Date.now()}_${Math.random().toString(16).slice(2)}`;
                const ops = [{ type: 'list.create', list: { name } }];

                if (lfEnabled && !navigator.onLine) {
                  localfirst.open()
                    .then(async () => {
                      await localfirst.pendingAdd({ idempotency_key: idem, createdAt: Date.now(), operations: ops });
                      await localfirst.applyOperationsLocally(ops);
                      await refreshLists().catch(() => {});
                      await refreshLfBadges().catch(() => {});
                      push({ kind: 'warn', message: '离线：已加入待同步队列' });
                    })
                    .catch(() => push({ kind: 'error', message: '本地存储失败' }));
                  return;
                }

                api
                  .propose({ idempotency_key: idem, operations: ops })
                  .then(({ changeset }) => {
                    if (changeset.policyDecision === 'ALLOW') return api.apply(changeset.id);
                    throw changeset.policyDecision === 'REQUIRE_APPROVAL'
                      ? { error: { message: '创建区块需要审批（M0 阶段不预期）' } }
                      : { error: { message: '被策略拒绝' } };
                  })
                  .then(async () => {
                    await refreshLists();
                    const latest = await api.lists();
                    const found = (latest.lists ?? []).find((l: any) => l.name === name);
                    if (found?.id) {
                      setSelectedListId(found.id);
                      nav('/lists');
                    }
                  })
                  .then(() => push({ kind: 'ok', message: '已创建区块' }))
                  .catch((e) => push({ kind: 'error', message: e?.error?.message ?? '发生错误' }));
              }}
              title="新建区块"
            >
              +
            </button>
          </div>
          {/* 清单列表 - 活跃和已完成都显示 */}
          <div className="sideList">
            {lists.filter((l: any) => !l.status || l.status === 'active' || l.status === 'completed').map((l: any) => (
                <div
                  key={l.id}
                  className={selectedListId === l.id ? 'sideItem active' : 'sideItem'}
                  onClick={() => {
                    setSelectedListId(l.id);
                    nav('/lists');
                  }}
                  style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', cursor: 'pointer' }}
                >
                  <span style={{
                    flex: 1,
                    textAlign: 'left',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap'
                  }}>
                    {String(l.access ?? 'workspace') === 'restricted' ? `${l.name} [共享]` : l.name}
                  </span>
                  <div className="sideItemActions" style={{ display: 'flex', gap: '2px', opacity: 0.5 }}>
                    <button
                      className="ghost"
                      style={{ padding: '2px 6px', fontSize: '12px', lineHeight: 1 }}
                      onClick={(e) => {
                        e.stopPropagation();
                        const newName = prompt('修改区块名称', l.name);
                        if (!newName || !newName.trim() || newName.trim() === l.name) return;
                        const ops = [{
                          type: 'list.update',
                          listId: l.id,
                          expectedVersion: l.version,
                          patch: { name: newName.trim() }
                        }];
                        const idem = `ui_list_edit_${l.id}_${Date.now()}`;
                        api.propose({ idempotency_key: idem, operations: ops })
                          .then((r: any) => {
                            if (r.changeset.policyDecision === 'ALLOW') return api.apply(r.changeset.id);
                            throw new Error(r.changeset.policyDecision === 'REQUIRE_APPROVAL' ? '需要审批' : '被拒绝');
                          })
                          .then(() => {
                            push({ kind: 'ok', message: '区块已重命名' });
                            refreshLists();
                          })
                          .catch((err: any) => push({ kind: 'error', message: err?.error?.message || err?.message || '操作失败' }));
                      }}
                      title="编辑区块"
                    >
                      ✎
                    </button>
                    <button
                      className="ghost"
                      style={{ padding: '2px 6px', fontSize: '12px', lineHeight: 1, color: 'var(--danger)' }}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (!confirm(`确定要删除区块「${l.name}」吗？\n区块内的任务将变为无区块状态，不会被删除。`)) return;
                        const ops = [{
                          type: 'list.delete',
                          listId: l.id,
                          expectedVersion: l.version
                        }];
                        const idem = `ui_list_delete_${l.id}_${Date.now()}`;
                        api.propose({ idempotency_key: idem, operations: ops })
                          .then((r: any) => {
                            if (r.changeset.policyDecision === 'ALLOW') return api.apply(r.changeset.id);
                            throw new Error(r.changeset.policyDecision === 'REQUIRE_APPROVAL' ? '需要审批' : '被拒绝');
                          })
                          .then(() => {
                            push({ kind: 'ok', message: '区块已删除' });
                            if (selectedListId === l.id) setSelectedListId(null);
                            refreshLists();
                          })
                          .catch((err: any) => push({ kind: 'error', message: err?.error?.message || err?.message || '操作失败' }));
                      }}
                      title="删除区块"
                    >
                      🗑
                    </button>
                  </div>
                </div>
            ))}
          </div>

          {/* 固定在底部的快捷入口 - 从下到上：垃圾桶、收集箱、已完成 */}
          <div style={{ marginTop: 'auto', paddingTop: '24px', display: 'flex', flexDirection: 'column', gap: '2px' }}>
            {/* 已完成 */}
            <button className="sideItem" onClick={() => nav('/done')} style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/>
                <polyline points="22 4 12 14.01 9 11.01"/>
              </svg>
              已完成
            </button>
            {/* 收集箱 */}
            <button className="sideItem" onClick={() => nav('/inbox')} style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                <path d="M22 12h-6l-2 3h-4l-2-3H2"/>
                <path d="M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>
              </svg>
              收集箱
            </button>
            {/* 垃圾桶 */}
            {smartVis.showTrash ? (
              <button className="sideItem" onClick={() => nav('/trash')} style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                  <polyline points="3 6 5 6 21 6"/>
                  <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
                </svg>
                垃圾桶
              </button>
            ) : null}
          </div>
        </aside>
      );
    }

    // 日历页 - 完全隐藏 Sidebar，让日历占满空间
    if (currentPath === '/calendar') {
      return null;
    }

    // 今天页面 - 隐藏 Sidebar，全宽布局
    if (currentPath === '/today') {
      return null;
    }

    // 审批页
    if (currentPath === '/approvals') {
      return (
        <aside className="sidebar">
          <div className="sidebarTitle">状态</div>
          <button className="sideItem active">待审批</button>
          <button className="sideItem">已通过</button>
          <button className="sideItem">已驳回</button>
        </aside>
      );
    }

    // 设置页
    if (currentPath === '/settings') {
      const tabs = [
        { id: 'account', label: '账号' },
        { id: 'spaces', label: '空间' },
        { id: 'members', label: '成员' },
        { id: 'blocks', label: '区块权限' },
        { id: 'ai', label: 'AI 设置' },
        { id: 'notifications', label: '提醒与通知' },
        { id: 'import', label: '导入导出' },
      ];
      const resolvedSettingsTab = tabs.some((tab) => tab.id === settingsTabState) ? settingsTabState : 'account';
      const switchSettingsTab = (tabId: string) => {
        setSettingsTabState(tabId);
        nav(`/settings?tab=${tabId}`);
      };
      return (
        <aside className="sidebar">
          <div className="sidebarTitle">设置</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            {tabs.map(tab => (
            <button
              key={tab.id}
              type="button"
              className={resolvedSettingsTab === tab.id ? 'sideItem active' : 'sideItem'}
              style={{
                marginBottom: 0,
                padding: '12px 16px',
                minHeight: '44px',
                display: 'flex',
                alignItems: 'center',
                position: 'relative',
                zIndex: 1,
                pointerEvents: 'auto'
              }}
              onMouseDown={() => switchSettingsTab(tab.id)}
              onClick={() => switchSettingsTab(tab.id)}
            >
              {tab.label}
            </button>
            ))}
          </div>
        </aside>
      );
    }

    // Agent 运行、专注、四象限 - 不需要 Sidebar
    if (['/agent-runs', '/focus', '/quadrant'].includes(currentPath)) {
      return null;
    }

    // 默认：显示简洁的侧边栏（固定在底部的快捷入口）
    return (
      <aside className="sidebar">
        <div style={{ marginTop: 'auto', display: 'flex', flexDirection: 'column', gap: '2px' }}>
          {/* 已完成 */}
          <button className="sideItem" onClick={() => nav('/done')} style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
              <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/>
              <polyline points="22 4 12 14.01 9 11.01"/>
            </svg>
            已完成
          </button>
          {/* 收集箱 */}
          <button className="sideItem" onClick={() => nav('/inbox')} style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
              <path d="M22 12h-6l-2 3h-4l-2-3H2"/>
              <path d="M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>
            </svg>
            收集箱
          </button>
          {/* 垃圾桶 */}
          <button className="sideItem" onClick={() => nav('/trash')} style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
              <polyline points="3 6 5 6 21 6"/>
              <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
            </svg>
            垃圾桶
          </button>
        </div>
      </aside>
    );
  }

  // Show loading state while checking auth
  if (checkingAuth) {
    return (
      <div style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        height: '100vh',
        backgroundColor: '#f5f5f5'
      }}>
        <div style={{ textAlign: 'center' }}>
          <div style={{
            width: '40px',
            height: '40px',
            border: '3px solid #e0e0e0',
            borderTopColor: '#4F46E5',
            borderRadius: '50%',
            animation: 'spin 1s linear infinite',
            margin: '0 auto 16px'
          }} />
          <style>{`
            @keyframes spin {
              to { transform: rotate(360deg); }
            }
          `}</style>
          <span style={{ color: '#666' }}>Loading...</span>
        </div>
      </div>
    );
  }

  // Show login page if not authenticated
  if (!isAuthenticated) {
    return <LoginPage onLoginSuccess={handleLoginSuccess} />;
  }

  // 全宽页面路径（无 Sidebar）
  const fullWidthPaths = ['/calendar', '/today', '/agent-runs', '/focus', '/quadrant'];
  const isFullWidth = fullWidthPaths.includes(currentPath);

  return (
    <div className="shell">
      <div className="topbar">
        <div className="brand">
          <Link to="/lists">
            <img src="/logo.png?v=20260311" alt="Task OS" className="brand-logo" />
          </Link>
        </div>

        {/* Search - 素朴 */}
        <div className="search-container">
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && nav('/search')}
            placeholder="搜索..."
          />
        </div>
      </div>

      <div
        className="layout"
        style={{
          gridTemplateColumns: selected
            ? (isFullWidth
                ? '56px 1fr 360px'  // 有选中：Rail + Canvas + Inspector
                : '56px 240px 1fr 360px')  // 有选中：Rail + Sidebar + Canvas + Inspector
            : (isFullWidth
                ? '56px 1fr'  // 无选中：Rail + 全宽 Canvas
                : '56px 240px 1fr')  // 无选中：Rail + Sidebar + 全宽 Canvas
        }}
      >
        <nav className="rail">
          {/* 全局 Tooltip */}
          <div
            className={`rail-tooltip ${railTooltip.visible ? 'visible' : ''}`}
            style={{ top: railTooltip.top }}
          >
            {railTooltip.text}
          </div>
          <div className="rail-main">
            <NavLink
              to="/lists"
              className={({ isActive }) => (isActive ? 'nav active' : 'nav')}
              onMouseEnter={(e) => setRailTooltip({ visible: true, text: '清单', top: e.currentTarget.getBoundingClientRect().top + e.currentTarget.getBoundingClientRect().height / 2 })}
              onMouseLeave={() => setRailTooltip(prev => ({ ...prev, visible: false }))}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                <circle cx="4" cy="6" r="1.5" fill="currentColor" stroke="none"/>
                <line x1="8" y1="6" x2="21" y2="6"/>
                <circle cx="4" cy="12" r="1.5" fill="currentColor" stroke="none"/>
                <line x1="8" y1="12" x2="21" y2="12"/>
                <circle cx="4" cy="18" r="1.5" fill="currentColor" stroke="none"/>
                <line x1="8" y1="18" x2="21" y2="18"/>
              </svg>
              <span>清单</span>
            </NavLink>
            <NavLink
              to="/today"
              className={({ isActive }) => (isActive ? 'nav active' : 'nav')}
              onMouseEnter={(e) => setRailTooltip({ visible: true, text: '今天', top: e.currentTarget.getBoundingClientRect().top + e.currentTarget.getBoundingClientRect().height / 2 })}
              onMouseLeave={() => setRailTooltip(prev => ({ ...prev, visible: false }))}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                <circle cx="12" cy="12" r="10"/>
                <path d="M12 6v6l4 2"/>
              </svg>
              <span>今天</span>
            </NavLink>
            <NavLink
              to="/calendar"
              className={({ isActive }) => (isActive ? 'nav active' : 'nav')}
              onMouseEnter={(e) => setRailTooltip({ visible: true, text: '日历', top: e.currentTarget.getBoundingClientRect().top + e.currentTarget.getBoundingClientRect().height / 2 })}
              onMouseLeave={() => setRailTooltip(prev => ({ ...prev, visible: false }))}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                <rect x="3" y="4" width="18" height="18" rx="2" ry="2"/>
                <line x1="16" y1="2" x2="16" y2="6"/>
                <line x1="8" y1="2" x2="8" y2="6"/>
                <line x1="3" y1="10" x2="21" y2="10"/>
              </svg>
              <span>日历</span>
            </NavLink>
            <NavLink
              to="/agent-runs"
              className={({ isActive }) => (isActive ? 'nav active' : 'nav')}
              onMouseEnter={(e) => setRailTooltip({ visible: true, text: 'Agent', top: e.currentTarget.getBoundingClientRect().top + e.currentTarget.getBoundingClientRect().height / 2 })}
              onMouseLeave={() => setRailTooltip(prev => ({ ...prev, visible: false }))}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/>
                <path d="M19 10v2a7 7 0 0 1-14 0v-2"/>
                <line x1="12" y1="19" x2="12" y2="22"/>
                <line x1="8" y1="22" x2="16" y2="22"/>
              </svg>
              <span>Agent</span>
            </NavLink>
            <NavLink
              to="/focus"
              className={({ isActive }) => (isActive ? 'nav active' : 'nav')}
              onMouseEnter={(e) => setRailTooltip({ visible: true, text: '专注', top: e.currentTarget.getBoundingClientRect().top + e.currentTarget.getBoundingClientRect().height / 2 })}
              onMouseLeave={() => setRailTooltip(prev => ({ ...prev, visible: false }))}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                <circle cx="12" cy="12" r="9"/>
                <circle cx="12" cy="12" r="5"/>
                <circle cx="12" cy="12" r="1"/>
              </svg>
              <span>专注</span>
            </NavLink>
            <NavLink
              to="/quadrant"
              className={({ isActive }) => (isActive ? 'nav active' : 'nav')}
              onMouseEnter={(e) => setRailTooltip({ visible: true, text: '四象限', top: e.currentTarget.getBoundingClientRect().top + e.currentTarget.getBoundingClientRect().height / 2 })}
              onMouseLeave={() => setRailTooltip(prev => ({ ...prev, visible: false }))}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                <rect x="3" y="3" width="7" height="7" rx="1"/>
                <rect x="14" y="3" width="7" height="7" rx="1"/>
                <rect x="14" y="14" width="7" height="7" rx="1"/>
                <rect x="3" y="14" width="7" height="7" rx="1"/>
              </svg>
              <span>四象限</span>
            </NavLink>
            <NavLink
              to="/review"
              className={({ isActive }) => (isActive ? 'nav active' : 'nav')}
              onMouseEnter={(e) => setRailTooltip({ visible: true, text: '复盘', top: e.currentTarget.getBoundingClientRect().top + e.currentTarget.getBoundingClientRect().height / 2 })}
              onMouseLeave={() => setRailTooltip(prev => ({ ...prev, visible: false }))}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                <path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/>
                <circle cx="12" cy="12" r="3"/>
                <path d="M12 5V3M12 21v-2M5 12H3m18 0h-2"/>
              </svg>
              <span>复盘</span>
            </NavLink>
          </div>

          <div className="rail-footer">
            {/* 审批 - 红章 */}
            <NavLink
              to="/approvals"
              className={({ isActive }) => (isActive ? 'nav active' : 'nav')}
              onMouseEnter={(e) => setRailTooltip({ visible: true, text: '审批', top: e.currentTarget.getBoundingClientRect().top + e.currentTarget.getBoundingClientRect().height / 2 })}
              onMouseLeave={() => setRailTooltip(prev => ({ ...prev, visible: false }))}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                <circle cx="12" cy="12" r="10"/>
                <path d="M9 12l2 2 4-4"/>
              </svg>
              <span>审批</span>
              {approvalsBadge > 0 && <span className="rail-badge">{approvalsBadge}</span>}
            </NavLink>

            {/* 通知 - 铃铛 */}
            <NavLink
              to="/notifications"
              className={({ isActive }) => (isActive ? 'nav active' : 'nav')}
              onMouseEnter={(e) => setRailTooltip({ visible: true, text: '通知', top: e.currentTarget.getBoundingClientRect().top + e.currentTarget.getBoundingClientRect().height / 2 })}
              onMouseLeave={() => setRailTooltip(prev => ({ ...prev, visible: false }))}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/>
                <path d="M13.73 21a2 2 0 0 1-3.46 0"/>
              </svg>
              <span>通知</span>
            </NavLink>

            {/* 设置 - 齿轮 */}
            <NavLink
              to="/settings"
              className={({ isActive }) => (isActive ? 'nav active' : 'nav')}
              onMouseEnter={(e) => setRailTooltip({ visible: true, text: '设置', top: e.currentTarget.getBoundingClientRect().top + e.currentTarget.getBoundingClientRect().height / 2 })}
              onMouseLeave={() => setRailTooltip(prev => ({ ...prev, visible: false }))}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                <circle cx="12" cy="12" r="3"/>
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/>
              </svg>
              <span>设置</span>
            </NavLink>
          </div>
        </nav>

        <SidebarContent />

        <main className="canvas" style={isReviewRoute ? { overflow: 'hidden' } : undefined}>
          {!isAuthenticated ? (
            <div className="empty">
              <h2>缺少 Token</h2>
              <p>
                运行 API 的 seed，然后把 human token 从 <code>apps/api/.dev.tokens.json</code> 复制到右上角。
              </p>
              {import.meta.env.DEV ? (
                <div className="actions">
                  <button
                    onClick={() => {
                      const base = getApiBase();
                      fetch(`${base}/dev/bootstrap`, { method: 'POST' })
                        .then((r) => r.text().then((t) => ({ ok: r.ok, json: t ? JSON.parse(t) : null })))
                        .then((out) => {
                          if (!out.ok) throw out.json;
                          const next = String(out.json?.tokens?.human ?? '').trim();
                          if (!next) throw new Error('自举接口未返回 token');
                          setToken(next);
                          setTokenState(next);
                          push({ kind: 'ok', message: '已生成并写入 Token' });
                        })
                        .catch((e) => push({ kind: 'error', message: e?.error?.message ?? e?.message ?? '自举失败' }));
                    }}
                  >
                    一键生成开发 Token
                  </button>
                </div>
              ) : null}
            </div>
          ) : (
            <Routes>
              <Route
                path="/all"
                element={<AllPage onSelect={setSelected} toast={push} event={lastEvent} />}
              />
	              <Route
	                path="/today"
	                element={<TodayPage onSelect={setSelected} toast={push} event={lastEvent} lfEnabled={lfEnabled} />}
	              />
	              <Route
	                path="/calendar"
	                element={
	                  <CalendarPage
	                    listId={selectedListId}
	                    inboxListId={inboxListId}
                      currentUserId={currentUserId}
	                    onSelect={setSelected}
	                    toast={push}
	                    event={lastEvent}
	                    lfEnabled={lfEnabled}
	                  />
	                }
	              />
              <Route
                path="/done"
                element={<DonePage onSelect={setSelected} toast={push} event={lastEvent} />}
              />
              <Route
                path="/review"
                element={<ReviewPage onSelect={setSelected} toast={push} currentUserId={currentUserId} />}
              />
              <Route
                path="/lists"
                element={
                  <ListsPage
                    listId={selectedListId}
                    inboxListId={inboxListId}
                    lists={lists}
                    smartFilter={smartFilter}
                    onSelect={setSelected}
                    toast={push}
                    event={lastEvent}
                    lfEnabled={lfEnabled}
                  />
                }
              />
              <Route
                path="/search"
                element={<SearchPage onSelect={setSelected} toast={push} event={lastEvent} />}
              />
              <Route
                path="/trash"
                element={<TrashPage onSelect={setSelected} toast={push} event={lastEvent} />}
              />
              <Route
                path="/inbox"
                element={<InboxPage inboxListId={inboxListId} lists={lists} targetListId={selectedListId} onSelect={setSelected} toast={push} event={lastEvent} lfEnabled={lfEnabled} />}
              />
              <Route
                path="/notifications"
                element={<NotificationsPage onSelect={setSelected} toast={push} event={lastEvent} />}
              />
              <Route
                path="/approvals"
                element={<ApprovalsPage onSelect={setSelected} toast={push} event={lastEvent} />}
              />
              <Route
                path="/agent-runs"
                element={<AgentCollaborationPage onSelect={setSelected} toast={push} event={lastEvent} />}
              />
              <Route
                path="/settings"
                element={
                  <SettingsPage
                    toast={push}
                    activeTabOverride={settingsTabState}
                    lfEnabled={lfEnabled}
                    lfOnline={lfOnline}
                    pendingCount={pendingBadge}
                    conflictCount={conflictsBadge}
                    onToggleLocalFirst={(next) => {
                      setLfEnabled(next);
                      try {
                        localStorage.setItem('taskos_localfirst', next ? '1' : '');
                      } catch {
                        // ignore
                      }
                      push({ kind: 'ok', message: next ? 'Local-first 已开启' : 'Local-first 已关闭' });
                      refreshLfBadges().catch(() => {});
                    }}
                    onSyncNow={() => {
                      catchUpFromFeed().catch(() => {});
                      flushPending().catch(() => {});
                    }}
                    onLogout={async () => {
                      sseStopRef.current?.();
                      localStorage.removeItem('task_os_token');
                      await auth.logout().catch(() => {});
                      setIsAuthenticated(false);
                      setCurrentUserId(null);
                      setCheckingAuth(false);
                    }}
                  />
                }
              />
              <Route path="/focus" element={<FocusPage toast={push} />} />
              <Route path="/quadrant" element={<QuadrantPage onSelect={setSelected} toast={push} />} />
              <Route path="/" element={<Navigate to="/lists" replace />} />
              <Route path="*" element={<div className="empty">Not found</div>} />
            </Routes>
          )}
        </main>

        {selected ? (
          <aside className="inspector">
            <Inspector selected={selected} lists={lists} onTaskUpdated={setSelected} />
          </aside>
        ) : null}
      </div>

      <div className="toasts">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.kind}`}>
            {t.message}
          </div>
        ))}
      </div>
    </div>
  );
}

function AllPage(props: {
  onSelect: (x: any) => void;
  toast: (t: { kind: Toast['kind']; message: string }) => void;
  event: { id: number; type: string; data: any } | null;
}) {
  const [tasks, setTasks] = useState<any[]>([]);

  async function refresh() {
    const r = await api.tasks();
    const rows = (r.tasks ?? []).filter((t) => !t.deletedAt && t.status !== 'draft');
    setTasks(rows);
  }

  useEffect(() => {
    refresh().catch(() => {});
  }, []);

  useEffect(() => {
    if (!props.event) return;
    if (props.event.type.startsWith('task.') || props.event.type.startsWith('changeset.')) {
      refresh().catch(() => {});
    }
  }, [props.event?.id]);

  return (
    <div className="page" style={{ height: '100%', maxHeight: '100%', overflowY: 'hidden', overflowX: 'hidden', paddingBottom: 0, gap: '10px' }}>
      <div className="pageHeader">
        <div>
          <div className="h1">全部</div>
          <div className="muted">所有非草稿任务</div>
        </div>
        <button onClick={() => refresh().catch(() => {})}>刷新</button>
      </div>

      <div className="table">
        {tasks.map((t) => (
          <div key={t.id} className="row upcomingRow" onClick={() => props.onSelect(t)}>
            <div className={t.status === 'done' ? 'title deleted' : 'title'}>{t.title}</div>
            <div className="meta">{t.dueAt ? new Date(t.dueAt).toLocaleDateString() : '-'}</div>
            <div />
            <div />
          </div>
        ))}
        {tasks.length === 0 ? <div className="empty">暂无任务</div> : null}
      </div>
    </div>
  );
}

function InboxPage(props: {
  inboxListId: string | null;
  lists: any[];
  targetListId: string | null;
  onSelect: (x: any) => void;
  toast: (t: { kind: Toast['kind']; message: string }) => void;
  event: { id: number; type: string; data: any } | null;
  lfEnabled: boolean;
}) {
  const [tasks, setTasks] = useState<any[]>([]);
  const [selectedIds, setSelectedIds] = useState<Record<string, boolean>>({});

  async function refresh() {
    // 收集箱显示两类任务：
    // 1. 在 Inbox 列表中且状态为 draft 的任务
    // 2. 没有分配区块（listId = null）且未完成的任务
    if (props.lfEnabled && !navigator.onLine) {
      await localfirst.open();
      const all = await localfirst.entitiesByType('task');
      const inboxTasks = (all ?? []).filter((t: any) =>
        !t.deletedAt &&
        t.status !== 'done' &&
        t.status !== 'canceled' &&
        (t.listId === null || t.listId === props.inboxListId)
      );
      setTasks(inboxTasks);
      return;
    }

    try {
      // 获取 Inbox 列表中的 draft 任务
      let allTasks: any[] = [];
      if (props.inboxListId) {
        const inboxData = await api.tasks({ list_id: props.inboxListId, status: 'draft', limit: 2000 });
        allTasks = inboxData.tasks ?? [];
      }

      // 获取没有区块的任务（listId = null）
      // 注意：API 不支持 list_id: null，需要获取所有任务后过滤
      const allData = await api.tasks({ limit: 2000 });
      const noListTasks = (allData.tasks ?? []).filter((t: any) =>
        !t.listId &&
        !t.deletedAt &&
        t.status !== 'done' &&
        t.status !== 'canceled'
      );

      // 合并去重
      const taskMap = new Map<string, any>();
      [...allTasks, ...noListTasks].forEach((t: any) => {
        if (t?.id && !taskMap.has(t.id)) {
          taskMap.set(t.id, t);
        }
      });
      setTasks(Array.from(taskMap.values()));

      if (props.lfEnabled) {
        await localfirst.open();
        for (const t of taskMap.values()) {
          if (t?.id) await localfirst.entityPut('task', t.id, t);
        }
      }
    } catch {
      if (props.lfEnabled) {
        await localfirst.open();
        const all = await localfirst.entitiesByType('task');
        const inboxTasks = (all ?? []).filter((t: any) =>
          !t.deletedAt &&
          t.status !== 'done' &&
          t.status !== 'canceled' &&
          (t.listId === null || t.listId === props.inboxListId)
        );
        setTasks(inboxTasks);
        return;
      }
      throw new Error('inbox refresh failed');
    }
  }

  useEffect(() => {
    refresh().catch(() => {});
  }, []);

  useEffect(() => {
    if (!props.event) return;
    if (props.event.type.startsWith('task.') || props.event.type.startsWith('changeset.')) {
      refresh().catch(() => {});
    }
  }, [props.event?.id]);

  async function proposeAndMaybeApply(operations: any[]) {
    const idem = `ui_${Date.now()}_${Math.random().toString(16).slice(2)}`;

    if (props.lfEnabled && !navigator.onLine) {
      await localfirst.open();
      await localfirst.pendingAdd({ idempotency_key: idem, createdAt: Date.now(), operations });
      await localfirst.applyOperationsLocally(operations);
      props.toast({ kind: 'warn', message: '离线：已加入待同步队列' });
      await refresh().catch(() => {});
      return;
    }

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

  // 检查任务完整度：优先级、指派人、截止时间、区块
  function getTaskCompleteness(t: any) {
    const hasPriority = typeof t.priority === 'number' && t.priority > 0;
    const hasAssignee = !!(t.assigneeUserId || t.assigneeAgentId);
    const hasDueAt = !!t.dueAt;
    const hasList = !!t.listId;
    return {
      priority: hasPriority,
      assignee: hasAssignee,
      dueAt: hasDueAt,
      list: hasList,
      complete: hasPriority && hasAssignee && hasDueAt && hasList,
      missingCount: [hasPriority, hasAssignee, hasDueAt, hasList].filter(v => !v).length
    };
  }

  // AI 整理：自动分配区块和优先级
  const [aiOrganizing, setAiOrganizing] = useState(false);

  async function aiOrganize() {
    if (tasks.length === 0) return;
    setAiOrganizing(true);

    try {
      // 获取可用区块（排除收集箱）
      const availableLists = (props.lists ?? []).filter((l) => l.id !== props.inboxListId);
      if (availableLists.length === 0) {
        props.toast({ kind: 'warn', message: '没有可用的目标区块' });
        return;
      }

      // 基于规则的智能分配（MVP 版本）
      // TODO: 接入真正的 AI API
      const ops: any[] = [];
      const results: { title: string; list: string; priority: number }[] = [];

      for (const t of tasks) {
        const title = (t.title || '').toLowerCase();
        let suggestedListId: string | null = null;
        let suggestedPriority = 2; // 默认中等优先级

        // 根据关键词匹配合适的区块（需要至少 2 个字符匹配才算）
        for (const list of availableLists) {
          const listName = (list.name || '').toLowerCase().trim();
          if (listName.length < 2) continue; // 跳过太短的名称

          // 精确匹配：任务标题包含区块名称
          if (title.includes(listName)) {
            suggestedListId = list.id;
            break;
          }
        }

        // 如果没有匹配到任何区块，保持 listId 为 null（不分配区块）
        // 用户可以手动选择区块

        // 根据关键词分配优先级
        if (/(紧急|urgent|asap|立即|马上|今天|today)/i.test(title)) {
          suggestedPriority = 4; // 高优先级
        } else if (/(重要|important|关键|核心)/i.test(title)) {
          suggestedPriority = 3;
        } else if (/(有空|someday|也许|可能|待定)/i.test(title)) {
          suggestedPriority = 1; // 低优先级
        }

        ops.push({
          type: 'task.update',
          taskId: t.id,
          expectedVersion: t.version,
          patch: {
            status: 'todo',
            listId: suggestedListId,
            priority: suggestedPriority
          }
        });

        const targetList = availableLists.find((l) => l.id === suggestedListId);
        results.push({
          title: t.title,
          list: targetList?.name || '未分类',
          priority: suggestedPriority
        });
      }

      // 应用变更
      const idem = `ui_ai_organize_${Date.now()}`;
      const { changeset } = await api.propose({ idempotency_key: idem, operations: ops });

      if (changeset.policyDecision === 'ALLOW') {
        await api.apply(changeset.id);

        // 显示整理结果 + 引导填写缺失信息
        const summary = results.map((r) => `「${r.title.slice(0, 15)}」→ ${r.list} (P${r.priority})`).slice(0, 5).join('\n');
        const needsAssignee = tasks.filter((t) => !t.assigneeUserId && !t.assigneeAgentId).length;
        const needsDueAt = tasks.filter((t) => !t.dueAt).length;

        let guide = '';
        if (needsAssignee > 0 || needsDueAt > 0) {
          guide = `\n\n📌 提醒：还有 ${needsAssignee} 个任务未指派，${needsDueAt} 个任务未设置截止时间，请点击任务补充信息。`;
        }

        props.toast({ kind: 'ok', message: `AI 整理完成！\n${summary}${results.length > 5 ? `\n... 共 ${results.length} 个任务` : ''}${guide}` });
        await refresh();
        setSelectedIds({});
      } else if (changeset.policyDecision === 'REQUIRE_APPROVAL') {
        props.toast({ kind: 'warn', message: 'AI 整理需要审批' });
      } else {
        props.toast({ kind: 'error', message: 'AI 整理被策略拒绝' });
      }
    } catch (e: any) {
      props.toast({ kind: 'error', message: e?.error?.message || e?.message || 'AI 整理失败' });
    } finally {
      setAiOrganizing(false);
    }
  }

  return (
    <div className="page">
      <div className="pageHeader">
        <div>
          <div className="h1">收集箱</div>
          <div className="muted">等待整理的任务 · 需完善：优先级、指派人、截止时间、区块</div>
        </div>
        <button onClick={() => refresh().catch(() => {})}>刷新</button>
      </div>

      {/* 整理工具栏 */}
      <div className="block" style={{ padding: '12px 16px', marginBottom: '16px' }}>
        <div style={{ display: 'flex', gap: '12px', alignItems: 'center', flexWrap: 'wrap' }}>
          <span style={{ fontSize: '14px', color: 'var(--ink-medium)' }}>
            待整理任务：<strong>{tasks.length}</strong> 个
          </span>
          <button
            onClick={aiOrganize}
            disabled={aiOrganizing || tasks.length === 0}
            style={{ background: aiOrganizing ? 'var(--ink-ghost)' : '#667eea', borderColor: '#667eea' }}
          >
            {aiOrganizing ? 'AI 整理中...' : '🤖 AI 整理'}
          </button>
        </div>
      </div>

      {/* 选中任务操作栏 */}
      {Object.keys(selectedIds).filter((k) => selectedIds[k]).length > 0 ? (
        <div className="block" style={{ padding: '12px 16px', marginBottom: '16px', background: 'var(--washi-aged)' }}>
          <div style={{ display: 'flex', gap: '12px', alignItems: 'center', flexWrap: 'wrap' }}>
            <span style={{ fontSize: '14px', fontWeight: 500 }}>
              已选择 {Object.keys(selectedIds).filter((k) => selectedIds[k]).length} 个任务
            </span>
            <button
              style={{ background: 'var(--danger)', color: '#fff' }}
              onClick={() => {
                const picked = tasks.filter((t) => selectedIds[t.id]);
                if (picked.length === 0) return;
                const ops = picked.map((t) => ({
                  type: 'task.soft_delete',
                  taskId: t.id,
                  expectedVersion: t.version
                }));
                proposeAndMaybeApply(ops)
                  .then(() => setSelectedIds({}))
                  .catch((e) => props.toast({ kind: 'error', message: e?.error?.message ?? 'Error' }));
              }}
            >
              删除所选
            </button>
            <button style={{ background: 'transparent', color: 'var(--ink-medium)' }} onClick={() => setSelectedIds({})}>
              取消选择
            </button>
          </div>
        </div>
      ) : null}

      <div className="table">
        {tasks.map((t) => {
          const completeness = getTaskCompleteness(t);
          return (
            <div key={t.id} className="row inboxRow" onClick={() => props.onSelect(t)}>
              <input
                type="checkbox"
                checked={Boolean(selectedIds[t.id])}
                onChange={(e) => {
                  e.stopPropagation();
                  setSelectedIds((m) => ({ ...m, [t.id]: e.target.checked }));
                }}
              />
              <div className="title" style={{ flex: 1 }}>{t.title}</div>
              {/* 完整度指示器 */}
              <div style={{ display: 'flex', gap: '4px', alignItems: 'center', marginRight: '8px' }}>
                <span
                  title={completeness.priority ? '优先级已设置' : '缺少优先级'}
                  style={{
                    padding: '2px 6px',
                    fontSize: '10px',
                    borderRadius: '4px',
                    background: completeness.priority ? 'var(--ok)' : 'var(--washi-dark)',
                    color: completeness.priority ? 'white' : 'var(--ink-faded)'
                  }}
                >
                  P
                </span>
                <span
                  title={completeness.assignee ? '已指派' : '缺少指派人'}
                  style={{
                    padding: '2px 6px',
                    fontSize: '10px',
                    borderRadius: '4px',
                    background: completeness.assignee ? 'var(--ok)' : 'var(--washi-dark)',
                    color: completeness.assignee ? 'white' : 'var(--ink-faded)'
                  }}
                >
                  @
                </span>
                <span
                  title={completeness.dueAt ? '截止时间已设置' : '缺少截止时间'}
                  style={{
                    padding: '2px 6px',
                    fontSize: '10px',
                    borderRadius: '4px',
                    background: completeness.dueAt ? 'var(--ok)' : 'var(--washi-dark)',
                    color: completeness.dueAt ? 'white' : 'var(--ink-faded)'
                  }}
                >
                  📅
                </span>
                <span
                  title={completeness.list ? '区块已选择' : '缺少区块'}
                  style={{
                    padding: '2px 6px',
                    fontSize: '10px',
                    borderRadius: '4px',
                    background: completeness.list ? 'var(--ok)' : 'var(--washi-dark)',
                    color: completeness.list ? 'white' : 'var(--ink-faded)'
                  }}
                >
                  📁
                </span>
              </div>
              <button
                className="danger"
                onClick={(e) => {
                  e.stopPropagation();
                  proposeAndMaybeApply([
                    { type: 'task.soft_delete', taskId: t.id, expectedVersion: t.version }
                  ]).catch((err) => props.toast({ kind: 'error', message: err?.error?.message ?? 'Error' }));
                }}
              >
                删除
              </button>
            </div>
          );
        })}
        {tasks.length === 0 ? <div className="empty">收集箱为空</div> : null}
      </div>
    </div>
  );
}

function TomorrowPage(props: {
  onSelect: (x: any) => void;
  toast: (t: { kind: Toast['kind']; message: string }) => void;
  event: { id: number; type: string; data: any } | null;
}) {
  const [tasks, setTasks] = useState<any[]>([]);

  async function refresh() {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const from = new Date(start.getTime() + 24 * 3600 * 1000);
    const to = new Date(from.getTime() + 24 * 3600 * 1000 - 1);

    const r = await api.tasks({ due_from: from.toISOString(), due_to: to.toISOString() });
    const inst = await api.taskInstances({ from: from.toISOString(), to: to.toISOString(), limit: 500 });
    setTasks([
      ...(r.tasks ?? []).filter((t) => t.status !== 'done' && t.status !== 'draft'),
      ...(inst.instances ?? []).filter((t) => t.status !== 'done')
    ]);
  }

  useEffect(() => {
    refresh().catch(() => {});
  }, []);

  useEffect(() => {
    if (!props.event) return;
    if (props.event.type.startsWith('task.') || props.event.type.startsWith('changeset.')) {
      refresh().catch(() => {});
    }
  }, [props.event?.id]);

  return (
    <div className="page">
      <div className="pageHeader">
        <div>
          <div className="h1">明天</div>
          <div className="muted">Due tomorrow</div>
        </div>
        <button onClick={() => refresh().catch(() => {})}>刷新</button>
      </div>

      <div className="table">
        {tasks.map((t) => (
          <div key={t.id} className="row upcomingRow" onClick={() => props.onSelect(t)}>
            <div className="title">{t.title}</div>
            <div className="meta">{t.dueAt ? new Date(t.dueAt).toLocaleString() : '-'}</div>
            <div />
            <div />
          </div>
        ))}
        {tasks.length === 0 ? <div className="empty">明天没有到期任务</div> : null}
      </div>
    </div>
  );
}

function BoardPage(props: {
  listId: string | null;
  onSelect: (x: any) => void;
  toast: (t: { kind: Toast['kind']; message: string }) => void;
  event: { id: number; type: string; data: any } | null;
  lfEnabled: boolean;
}) {
  const [rows, setRows] = useState<any[]>([]);
  const [groupBy, setGroupBy] = useState<'status' | 'priority' | 'tag'>('status');
  const [tag, setTag] = useState<string>('');

  async function refresh() {
    async function refreshFromLocal() {
      await localfirst.open();
      const all = await localfirst.entitiesByType('task');
      const filtered = (all ?? []).filter((t: any) => {
        if (!t) return false;
        if (t.deletedAt) return false;
        if (t.status === 'draft') return false;
        if (props.listId && t.listId !== props.listId) return false;
        return true;
      });
      setRows(filtered);
    }

    if (props.lfEnabled && !navigator.onLine) {
      await refreshFromLocal();
      return;
    }

    try {
      const r = await api.tasks({ list_id: props.listId ?? undefined, limit: 4000 });
      const filtered = (r.tasks ?? []).filter((t: any) => !t.deletedAt && t.status !== 'draft');
      setRows(filtered);
      if (props.lfEnabled) {
        await localfirst.open();
        for (const t of r.tasks ?? []) {
          if (t?.id) await localfirst.entityPut('task', t.id, t);
        }
      }
    } catch {
      if (props.lfEnabled) {
        await refreshFromLocal();
        return;
      }
      throw new Error('board refresh failed');
    }
  }

  useEffect(() => {
    refresh().catch(() => {});
  }, [props.listId]);

  useEffect(() => {
    if (!props.event) return;
    if (props.event.type.startsWith('task.') || props.event.type.startsWith('changeset.')) {
      refresh().catch(() => {});
    }
  }, [props.event?.id]);

  async function proposeAndMaybeApply(operations: any[]) {
    const idem = `ui_${Date.now()}_${Math.random().toString(16).slice(2)}`;

    if (props.lfEnabled && !navigator.onLine) {
      await localfirst.open();
      await localfirst.pendingAdd({ idempotency_key: idem, createdAt: Date.now(), operations });
      await localfirst.applyOperationsLocally(operations);
      props.toast({ kind: 'warn', message: '离线：已加入待同步队列' });
      await refresh().catch(() => {});
      return;
    }

    const { changeset } = await api.propose({ idempotency_key: idem, operations });
    if (changeset.policyDecision === 'ALLOW') {
      await api.apply(changeset.id);
      props.toast({ kind: 'ok', message: '已应用' });
      await refresh();
      return;
    }
    if (changeset.policyDecision === 'REQUIRE_APPROVAL') {
      props.toast({ kind: 'warn', message: '需要审批' });
      await refresh();
      return;
    }
    props.toast({ kind: 'error', message: '被策略拒绝' });
    await refresh();
  }

  const tagOptions = useMemo(() => {
    const s = new Set<string>();
    for (const t of rows) {
      const tags = Array.isArray(t.tags) ? t.tags : [];
      for (const x of tags) {
        if (typeof x === 'string' && x.trim()) s.add(x.trim());
      }
    }
    return Array.from(s).sort((a, b) => a.localeCompare(b)).slice(0, 50);
  }, [rows]);

  useEffect(() => {
    if (groupBy !== 'tag') return;
    if (tag && tagOptions.includes(tag)) return;
    if (tagOptions[0]) setTag(tagOptions[0]);
  }, [groupBy, tag, tagOptions.join('|')]);

  const { columns, grouped } = useMemo(() => {
    if (groupBy === 'status') {
      const cols = [
        { key: 'todo', label: 'To Do' },
        { key: 'doing', label: 'Doing' },
        { key: 'done', label: 'Done' },
        { key: 'canceled', label: 'Canceled' }
      ];
      const g: Record<string, any[]> = { todo: [], doing: [], done: [], canceled: [] };
      for (const t of rows) {
        const k = t.status || 'todo';
        g[k] = g[k] ?? [];
        g[k].push(t);
      }
      for (const k of Object.keys(g)) {
        g[k].sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
      }
      return { columns: cols, grouped: g };
    }

    if (groupBy === 'priority') {
      const cols = [
        { key: '3', label: 'P3 (High)' },
        { key: '2', label: 'P2' },
        { key: '1', label: 'P1' },
        { key: '0', label: 'None' }
      ];
      const g: Record<string, any[]> = { '3': [], '2': [], '1': [], '0': [] };
      for (const t of rows) {
        const p = typeof t.priority === 'number' ? t.priority : 0;
        const k = String([0, 1, 2, 3].includes(p) ? p : 0);
        g[k] = g[k] ?? [];
        g[k].push(t);
      }
      for (const k of Object.keys(g)) {
        g[k].sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
      }
      return { columns: cols, grouped: g };
    }

    // tag
    const cols = [
      { key: 'tagged', label: tag ? `Has tag: ${tag}` : 'Has tag' },
      { key: 'untagged', label: tag ? `Missing tag: ${tag}` : 'Missing tag' }
    ];
    const g: Record<string, any[]> = { tagged: [], untagged: [] };
    for (const t of rows) {
      const tags = Array.isArray(t.tags) ? t.tags : [];
      const has = tag ? tags.includes(tag) : false;
      (has ? g.tagged : g.untagged).push(t);
    }
    for (const k of Object.keys(g)) {
      g[k].sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
    }
    return { columns: cols, grouped: g };
  }, [rows, groupBy, tag]);

  return (
    <div className="page">
      <div className="pageHeader">
        <div>
          <div className="h1">看板</div>
          <div className="muted">Drag tasks between columns. Uses current selected list.</div>
        </div>
        <div className="actions">
          <select value={groupBy} onChange={(e) => setGroupBy(e.target.value as any)}>
            <option value="status">Group: Status</option>
            <option value="priority">Group: Priority</option>
            <option value="tag">Group: Tag</option>
          </select>
          {groupBy === 'tag' ? (
            <select value={tag} onChange={(e) => setTag(e.target.value)} disabled={tagOptions.length === 0}>
              {tagOptions.length === 0 ? <option value="">(No tags)</option> : null}
              {tagOptions.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          ) : null}
          <button onClick={() => refresh().catch(() => {})}>刷新</button>
        </div>
      </div>

      <div className="boardGrid">
        {columns.map((c) => (
          <div
            key={c.key}
            className="boardCol"
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              const raw = e.dataTransfer.getData('application/json');
              if (!raw) return;
              try {
                const data = JSON.parse(raw);
                if (data.kind !== 'task') return;
                let patch: any = null;
                if (groupBy === 'status') {
                  if (data.status === c.key) return;
                  patch = { status: c.key };
                } else if (groupBy === 'priority') {
                  const p = Number(c.key);
                  if (!Number.isFinite(p)) return;
                  if ((typeof data.priority === 'number' ? data.priority : 0) === p) return;
                  patch = { priority: p };
                } else {
                  if (!tag) return;
                  const tags = Array.isArray(data.tags) ? data.tags.filter((x: any) => typeof x === 'string') : [];
                  const has = tags.includes(tag);
                  if (c.key === 'tagged') {
                    if (has) return;
                    patch = { tags: Array.from(new Set([...tags, tag])) };
                  } else {
                    if (!has) return;
                    patch = { tags: tags.filter((x: string) => x !== tag) };
                  }
                }
                proposeAndMaybeApply([
                  {
                    type: 'task.update',
                    taskId: data.taskId,
                    expectedVersion: data.version,
                    patch
                  }
                ]).catch((err) => props.toast({ kind: 'error', message: err?.error?.message ?? 'Error' }));
              } catch {
                // ignore
              }
            }}
          >
            <div className="boardColHeader">
              <div className="h2">{c.label}</div>
              <div className="muted small">{(grouped[c.key] ?? []).length}</div>
            </div>
            <div className="boardColBody">
              {(grouped[c.key] ?? []).map((t) => (
                <div
                  key={t.id}
                  className="boardCard"
                  draggable
                  onDragStart={(e) => {
                    e.dataTransfer.setData(
                      'application/json',
                      JSON.stringify({
                        kind: 'task',
                        taskId: t.id,
                        version: t.version,
                        status: t.status,
                        priority: t.priority ?? 0,
                        tags: Array.isArray(t.tags) ? t.tags : []
                      })
                    );
                    e.dataTransfer.effectAllowed = 'move';
                  }}
                  onClick={() => props.onSelect(t)}
                >
                  <div className="boardTitle">{t.title}</div>
                  <div className="boardMeta">
                    <span className="muted small">{t.dueAt ? new Date(t.dueAt).toLocaleDateString() : 'No due'}</span>
                    <span className="muted small">v{t.version}</span>
                  </div>
                </div>
              ))}
              {(grouped[c.key] ?? []).length === 0 ? <div className="boardEmpty">Drop tasks here</div> : null}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function DonePage(props: {
  onSelect: (x: any) => void;
  toast: (t: { kind: Toast['kind']; message: string }) => void;
  event: { id: number; type: string; data: any } | null;
}) {
  const [tasks, setTasks] = useState<any[]>([]);

  async function refresh() {
    const r = await api.tasks({ status: 'done' });
    setTasks((r.tasks ?? []).filter((t) => !t.deletedAt && t.status !== 'draft'));
  }

  useEffect(() => {
    refresh().catch(() => {});
  }, []);

  useEffect(() => {
    if (!props.event) return;
    if (props.event.type.startsWith('task.') || props.event.type.startsWith('changeset.')) {
      refresh().catch(() => {});
    }
  }, [props.event?.id]);

  return (
    <div className="page">
      <div className="pageHeader">
        <div>
          <div className="h1">已完成</div>
          <div className="muted">Done tasks</div>
        </div>
        <button onClick={() => refresh().catch(() => {})}>刷新</button>
      </div>

      <div className="table">
        {tasks.map((t) => (
          <div key={t.id} className="row upcomingRow" onClick={() => props.onSelect(t)}>
            <div className="title deleted">{t.title}</div>
            <div className="meta">{t.dueAt ? new Date(t.dueAt).toLocaleDateString() : '-'}</div>
            <div />
            <div />
          </div>
        ))}
        {tasks.length === 0 ? <div className="empty">No completed tasks</div> : null}
      </div>
    </div>
  );
}

function TrashPage(props: {
  onSelect: (x: any) => void;
  toast: (t: { kind: Toast['kind']; message: string }) => void;
  event: { id: number; type: string; data: any } | null;
}) {
  const [tasks, setTasks] = useState<any[]>([]);

  async function refresh() {
    const data = await api.tasks({ only_deleted: true });
    setTasks(data.tasks);
  }

  useEffect(() => {
    refresh().catch(() => {});
  }, []);

  useEffect(() => {
    if (!props.event) return;
    if (props.event.type.startsWith('task.') || props.event.type.startsWith('changeset.')) {
      refresh().catch(() => {});
    }
  }, [props.event?.id]);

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

  return (
    <div className="page">
      <div className="pageHeader">
        <div>
          <div className="h1">垃圾桶</div>
          <div className="muted">Soft-deleted tasks</div>
        </div>
        <button onClick={() => refresh().catch(() => {})}>刷新</button>
      </div>

      <div className="table">
        {tasks.map((t) => (
          <div key={t.id} className="row" onClick={() => props.onSelect(t)}>
            <div className="title deleted">{t.title}</div>
            <div className="meta">v{t.version}</div>
            <button
              onClick={(e) => {
                e.stopPropagation();
                proposeAndMaybeApply([
                  { type: 'task.restore', taskId: t.id, expectedVersion: t.version }
                ]).catch((err) => props.toast({ kind: 'error', message: err?.error?.message ?? 'Error' }));
              }}
            >
              Restore
            </button>
            <div />
          </div>
        ))}
        {tasks.length === 0 ? <div className="empty">垃圾桶为空</div> : null}
      </div>
    </div>
  );
}

function SearchPage(props: {
  onSelect: (x: any) => void;
  toast: (t: { kind: Toast['kind']; message: string }) => void;
  event: { id: number; type: string; data: any } | null;
}) {
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [results, setResults] = useState<{ tasks: any[]; lists: any[]; approvals: any[]; agent_runs: any[] }>({
    tasks: [],
    lists: [],
    approvals: [],
    agent_runs: []
  });

  async function runSearch(nextQuery: string) {
    const q = nextQuery.trim();
    if (!q) {
      setResults({ tasks: [], lists: [], approvals: [], agent_runs: [] });
      return;
    }
    setLoading(true);
    try {
      const json = await api.search(q);
      setResults({
        tasks: json.tasks ?? [],
        lists: json.lists ?? [],
        approvals: json.approvals ?? [],
        agent_runs: json.agent_runs ?? []
      });
    } catch (e: any) {
      props.toast({ kind: 'error', message: e?.error?.message ?? '搜索失败' });
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="page">
      <div className="pageHeader">
        <div>
          <div className="h1">搜索</div>
          <div className="muted">任务、区块、审批、Agent 运行记录</div>
        </div>
        <div className="actions">
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') runSearch(query).catch(() => {});
            }}
            placeholder="输入关键词后回车"
            style={{ minWidth: '280px' }}
          />
          <button onClick={() => runSearch(query).catch(() => {})}>{loading ? '搜索中...' : '搜索'}</button>
        </div>
      </div>

      <div className="section">
        <div className="h2">任务</div>
        <div className="table">
          {results.tasks.map((t) => (
            <div key={t.id} className="row" onClick={() => props.onSelect(t)}>
              <div className={t.status === 'done' ? 'title deleted' : 'title'}>{t.title}</div>
              <div className="meta">{t.status}</div>
              <div className="meta">{t.dueAt ? new Date(t.dueAt).toLocaleDateString() : '-'}</div>
              <div className="meta">{typeof t.priority === 'number' ? `P${4 - t.priority}` : '-'}</div>
            </div>
          ))}
          {!loading && query.trim() && results.tasks.length === 0 ? <div className="empty">没有匹配任务</div> : null}
        </div>
      </div>

      <div className="section">
        <div className="h2">区块</div>
        <div className="table">
          {results.lists.map((x) => (
            <div key={x.id} className="row">
              <div className="title">{x.name}</div>
              <div className="meta">区块</div>
              <div />
              <div className="meta">{x.id}</div>
            </div>
          ))}
          {!loading && query.trim() && results.lists.length === 0 ? <div className="empty">没有匹配区块</div> : null}
        </div>
      </div>

      <div className="section">
        <div className="h2">审批</div>
        <div className="table">
          {results.approvals.map((x) => (
            <div key={x.id} className="row">
              <div className="title">{x.reason || x.action || '审批项'}</div>
              <div className="meta">{x.decision || 'pending'}</div>
              <div className="meta">{x.createdAt ? new Date(x.createdAt).toLocaleString() : '-'}</div>
              <div className="meta">{x.id}</div>
            </div>
          ))}
          {!loading && query.trim() && results.approvals.length === 0 ? <div className="empty">没有匹配审批</div> : null}
        </div>
      </div>

      <div className="section">
        <div className="h2">Agent 运行</div>
        <div className="table">
          {results.agent_runs.map((x) => (
            <div key={x.id} className="row">
              <div className="title">{x.title || x.taskTitle || x.id}</div>
              <div className="meta">{x.status || '-'}</div>
              <div className="meta">{x.createdAt ? new Date(x.createdAt).toLocaleString() : '-'}</div>
              <div className="meta">{x.id}</div>
            </div>
          ))}
          {!loading && query.trim() && results.agent_runs.length === 0 ? <div className="empty">没有匹配运行记录</div> : null}
        </div>
      </div>
    </div>
  );
}

function NotificationsPage(props: {
  onSelect: (x: any) => void;
  toast: (t: { kind: Toast['kind']; message: string }) => void;
  event: { id: number; type: string; data: any } | null;
}) {
  const [status, setStatus] = useState<'pending' | 'acked'>('pending');
  const [items, setItems] = useState<any[]>([]);

  async function refresh() {
    try {
      const json = await api.notifications(status);
      setItems(json.notifications ?? []);
    } catch (e: any) {
      props.toast({ kind: 'error', message: e?.error?.message ?? '加载通知失败' });
    }
  }

  useEffect(() => {
    refresh().catch(() => {});
  }, [status]);

  useEffect(() => {
    if (!props.event) return;
    if (props.event.type.startsWith('notification.') || props.event.type.startsWith('reminder.')) {
      refresh().catch(() => {});
    }
  }, [props.event?.id]);

  const kindLabel = (kind: string) => {
    const map: Record<string, string> = {
      approval_decision: '审批结果',
      reminder: '到期提醒',
      task_completed: '任务完成',
      'task.completed': '任务完成',
      agent_failure: 'Agent 失败',
      agent_run_failed: '运行失败',
      sync_failure: '同步失败',
      comment_mention: '@提及',
      workspace_invitation: '空间邀请',
      'workspace.invitation': '空间邀请'
    };
    return map[kind] || kind;
  };

  return (
    <div className="page">
      <div className="pageHeader">
        <div>
          <div className="h1">通知</div>
          <div className="muted">仅展示当前收件人的通知记录</div>
        </div>
        <div className="actions">
          <select value={status} onChange={(e) => setStatus(e.target.value as 'pending' | 'acked')}>
            <option value="pending">待处理</option>
            <option value="acked">已确认</option>
          </select>
          <button onClick={() => refresh().catch(() => {})}>刷新</button>
        </div>
      </div>

      <div className="table">
        {items.map((x) => (
          <div key={x.id} className="row">
            <div className="title">{kindLabel(String(x.kind || x.type || 'notification'))}</div>
            <div className="meta">{x.createdAt ? new Date(x.createdAt).toLocaleString() : '-'}</div>
            <div className="meta">{x.status || status}</div>
            <div className="meta">{x.id}</div>
          </div>
        ))}
        {items.length === 0 ? <div className="empty">暂无通知</div> : null}
      </div>
    </div>
  );
}

function ApprovalsPage(props: {
  onSelect: (x: any) => void;
  toast: (t: { kind: Toast['kind']; message: string }) => void;
  event: { id: number; type: string; data: any } | null;
}) {
  const [decision, setDecision] = useState<'pending' | 'approved' | 'rejected'>('pending');
  const [items, setItems] = useState<any[]>([]);
  const [actingId, setActingId] = useState<string | null>(null);

  async function refresh() {
    try {
      const json = await api.approvals(decision);
      setItems(json.approvals ?? []);
    } catch (e: any) {
      props.toast({ kind: 'error', message: e?.error?.message ?? '加载审批失败' });
    }
  }

  useEffect(() => {
    refresh().catch(() => {});
  }, [decision]);

  useEffect(() => {
    if (!props.event) return;
    if (props.event.type.startsWith('approval.')) {
      refresh().catch(() => {});
    }
  }, [props.event?.id]);

  async function act(kind: 'approve' | 'reject', approvalId: string) {
    setActingId(approvalId);
    try {
      if (kind === 'approve') await api.approve(approvalId);
      else await api.reject(approvalId);
      props.toast({ kind: 'ok', message: kind === 'approve' ? '已批准' : '已拒绝' });
      await refresh();
    } catch (e: any) {
      props.toast({ kind: 'error', message: e?.error?.message ?? '审批操作失败' });
    } finally {
      setActingId(null);
    }
  }

  return (
    <div className="page">
      <div className="pageHeader">
        <div>
          <div className="h1">审批</div>
          <div className="muted">查看并处理待审批变更</div>
        </div>
        <div className="actions">
          <select value={decision} onChange={(e) => setDecision(e.target.value as 'pending' | 'approved' | 'rejected')}>
            <option value="pending">待审批</option>
            <option value="approved">已通过</option>
            <option value="rejected">已拒绝</option>
          </select>
          <button onClick={() => refresh().catch(() => {})}>刷新</button>
        </div>
      </div>

      <div className="table">
        {items.map((x) => (
          <div key={x.id} className="row">
            <div className="title">{x.reason || x.policyReason || '待审批变更'}</div>
            <div className="meta">{x.decision || 'pending'}</div>
            <div className="meta">{x.createdAt ? new Date(x.createdAt).toLocaleString() : '-'}</div>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              {decision === 'pending' ? (
                <>
                  <button disabled={actingId === x.id} onClick={() => act('approve', x.id).catch(() => {})}>
                    通过
                  </button>
                  <button disabled={actingId === x.id} onClick={() => act('reject', x.id).catch(() => {})}>
                    拒绝
                  </button>
                </>
              ) : (
                <span className="muted small">{x.id}</span>
              )}
            </div>
          </div>
        ))}
        {items.length === 0 ? <div className="empty">暂无审批记录</div> : null}
      </div>
    </div>
  );
}

function FocusPage(props: { toast: (t: { kind: Toast['kind']; message: string }) => void }) {
  const [tasks, setTasks] = useState<any[]>([]);

  async function refresh() {
    try {
      const json = await api.tasks({ status: 'todo', limit: 200 });
      const rows = (json.tasks ?? [])
        .filter((t: any) => !t.deletedAt && t.status !== 'draft')
        .sort((a: any, b: any) => {
          const pa = Number.isFinite(a?.priority) ? Number(a.priority) : 0;
          const pb = Number.isFinite(b?.priority) ? Number(b.priority) : 0;
          if (pb !== pa) return pb - pa;
          const da = a?.dueAt ? new Date(a.dueAt).getTime() : Number.POSITIVE_INFINITY;
          const db = b?.dueAt ? new Date(b.dueAt).getTime() : Number.POSITIVE_INFINITY;
          return da - db;
        })
        .slice(0, 12);
      setTasks(rows);
    } catch (e: any) {
      props.toast({ kind: 'error', message: e?.error?.message ?? '加载专注任务失败' });
    }
  }

  useEffect(() => {
    refresh().catch(() => {});
  }, []);

  return (
    <div className="page">
      <div className="pageHeader">
        <div>
          <div className="h1">专注</div>
          <div className="muted">按优先级和截止日期排序的待办聚焦视图</div>
        </div>
        <button onClick={() => refresh().catch(() => {})}>刷新</button>
      </div>

      <div className="table">
        {tasks.map((t, idx) => (
          <div key={t.id} className="row">
            <div className="title">{idx + 1}. {t.title}</div>
            <div className="meta">{typeof t.priority === 'number' ? `P${4 - t.priority}` : '-'}</div>
            <div className="meta">{t.dueAt ? new Date(t.dueAt).toLocaleString() : '无截止日期'}</div>
            <div className="meta">{t.estimatedMinutes ? `${t.estimatedMinutes}m` : '-'}</div>
          </div>
        ))}
        {tasks.length === 0 ? <div className="empty">暂无可专注任务</div> : null}
      </div>
    </div>
  );
}

function QuadrantPage(props: {
  onSelect: (x: any) => void;
  toast: (t: { kind: Toast['kind']; message: string }) => void;
}) {
  const [tasks, setTasks] = useState<any[]>([]);

  async function refresh() {
    try {
      const json = await api.tasks({ status: 'todo', limit: 400 });
      setTasks((json.tasks ?? []).filter((t: any) => !t.deletedAt && t.status !== 'draft'));
    } catch (e: any) {
      props.toast({ kind: 'error', message: e?.error?.message ?? '加载四象限失败' });
    }
  }

  useEffect(() => {
    refresh().catch(() => {});
  }, []);

  const quadrants = useMemo(() => {
    const now = Date.now();
    const groups = { q1: [] as any[], q2: [] as any[], q3: [] as any[], q4: [] as any[] };
    for (const t of tasks) {
      const important = Number.isFinite(t?.priority) ? Number(t.priority) >= 2 : false;
      const urgent = t?.dueAt ? new Date(t.dueAt).getTime() - now <= 24 * 3600 * 1000 : false;
      if (important && urgent) groups.q1.push(t);
      else if (important && !urgent) groups.q2.push(t);
      else if (!important && urgent) groups.q3.push(t);
      else groups.q4.push(t);
    }
    return groups;
  }, [tasks]);

  const renderQuadrant = (title: string, rows: any[]) => (
    <div className="boardCol" style={{ minHeight: 280 }}>
      <div className="boardColHeader">
        <div className="h2">{title}</div>
        <div className="muted small">{rows.length}</div>
      </div>
      <div className="boardColBody">
        {rows.map((t) => (
          <div key={t.id} className="boardCard" onClick={() => props.onSelect(t)}>
            <div className="boardTitle">{t.title}</div>
            <div className="boardMeta">
              <span className="muted small">{typeof t.priority === 'number' ? `P${4 - t.priority}` : '-'}</span>
              <span className="muted small">{t.dueAt ? new Date(t.dueAt).toLocaleDateString() : '无截止日期'}</span>
            </div>
          </div>
        ))}
        {rows.length === 0 ? <div className="boardEmpty">暂无任务</div> : null}
      </div>
    </div>
  );

  return (
    <div className="page">
      <div className="pageHeader">
        <div>
          <div className="h1">四象限</div>
          <div className="muted">按重要/紧急拆分任务</div>
        </div>
        <button onClick={() => refresh().catch(() => {})}>刷新</button>
      </div>
      <div className="boardGrid" style={{ gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' }}>
        {renderQuadrant('重要且紧急', quadrants.q1)}
        {renderQuadrant('重要不紧急', quadrants.q2)}
        {renderQuadrant('不重要但紧急', quadrants.q3)}
        {renderQuadrant('不重要不紧急', quadrants.q4)}
      </div>
    </div>
  );
}



function parseQuickAdd(input: string): { title: string; dueAt: string | null } {
  let s = input.trim();
  if (!s) return { title: '', dueAt: null };

  let dueAt: string | null = null;
  const now = new Date();

  const setAtLocalHour = (d: Date, hour: number) => {
    const x = new Date(d);
    x.setHours(hour, 0, 0, 0);
    return x.toISOString();
  };

  const lower = s.toLowerCase();
  if (/\b(today)\b/.test(lower) || s.includes('今天')) {
    dueAt = setAtLocalHour(now, 18);
    s = s.replace(/\b(today)\b/i, '').replace('今天', '').trim();
  } else if (/\b(tomorrow)\b/.test(lower) || s.includes('明天')) {
    const d = new Date(now.getTime() + 24 * 3600 * 1000);
    dueAt = setAtLocalHour(d, 18);
    s = s.replace(/\b(tomorrow)\b/i, '').replace('明天', '').trim();
  } else {
    const m = s.match(/\b(\d{4})[-/](\d{2})[-/](\d{2})\b/);
    if (m) {
      const y = Number(m[1]);
      const mm = Number(m[2]);
      const dd = Number(m[3]);
      const d = new Date();
      d.setFullYear(y, mm - 1, dd);
      dueAt = setAtLocalHour(d, 18);
      s = s.replace(m[0], '').trim();
    }
  }

  return { title: s, dueAt };
}
