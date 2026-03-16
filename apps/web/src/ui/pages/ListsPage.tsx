import React, { useEffect, useMemo, useState } from 'react';
import type { Toast } from '../../hooks/useToasts';
import { api } from '../../api/client';
import { localfirst } from '../../localfirst/localfirst';
import { TaskComposer } from '../../components/TaskComposer';
import { DueDatePicker } from '../../components/DueDatePicker';

export function ListsPage(props: {
  listId: string | null;
  inboxListId: string | null;
  lists: any[];
  smartFilter: 'all' | 'incomplete' | 'today' | 'tomorrow' | 'next7';
  onSelect: (x: any) => void;
  toast: (t: { kind: Toast['kind']; message: string }) => void;
  event: { id: number; type: string; data: any } | null;
  lfEnabled: boolean;
}) {
  const [allTasks, setAllTasks] = useState<any[]>([]);
  const [agents, setAgents] = useState<any[]>([]);
  const [members, setMembers] = useState<any[]>([]);
  const [title, setTitle] = useState('');
  const [composerOpen, setComposerOpen] = useState(false);
  const [showAssignedOnly, setShowAssignedOnly] = useState(false);
  const [sortBy, setSortBy] = useState<'priority' | 'assignee' | 'dueAt'>('dueAt');
  const [sortDesc, setSortDesc] = useState(false);
  const [showSortMenu, setShowSortMenu] = useState(false);
  const [editingDueDate, setEditingDueDate] = useState<{ taskId: string; currentDueAt: string | null } | null>(null);
  const [completingTask, setCompletingTask] = useState<{ id: string; title: string; version: number } | null>(null);

  // Filter tasks based on smartFilter, listId, and assigned filter
  const tasks = useMemo(() => {
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);
    const next7Days = new Date(today);
    next7Days.setDate(next7Days.getDate() + 7);

    return allTasks.filter((t: any) => {
      // First filter by listId if specified
      if (props.listId && t.listId !== props.listId) return false;

      // Filter by assigned (check both user and agent assignee)
      const hasUserAssignee = t.assigneeUserId || t.assignee_user_id;
      const hasAgentAssignee = t.assigneeAgentId || t.assignee_agent_id;
      if (showAssignedOnly && !hasUserAssignee && !hasAgentAssignee) return false;

      // Then filter by smartFilter
      switch (props.smartFilter) {
        case 'all':
          return true;
        case 'incomplete':
          return t.status !== 'done' && t.status !== 'canceled';
        case 'today': {
          if (!t.dueAt) return false;
          const due = new Date(t.dueAt);
          return due >= today && due < tomorrow;
        }
        case 'tomorrow': {
          if (!t.dueAt) return false;
          const due = new Date(t.dueAt);
          const tomorrowEnd = new Date(tomorrow);
          tomorrowEnd.setDate(tomorrowEnd.getDate() + 1);
          return due >= tomorrow && due < tomorrowEnd;
        }
        case 'next7': {
          if (!t.dueAt) return false;
          const due = new Date(t.dueAt);
          return due >= today && due < next7Days;
        }
        default:
          return true;
      }
    }).sort((a: any, b: any) => {
      let comparison = 0;
      switch (sortBy) {
        case 'priority':
          comparison = (b.priority ?? 0) - (a.priority ?? 0);
          break;
        case 'assignee':
          const aHasAssignee = (a.assigneeUserId || a.assignee_user_id || a.assigneeAgentId || a.assignee_agent_id) ? 1 : 0;
          const bHasAssignee = (b.assigneeUserId || b.assignee_user_id || b.assigneeAgentId || b.assignee_agent_id) ? 1 : 0;
          comparison = aHasAssignee - bHasAssignee;
          break;
        case 'dueAt':
          if (!a.dueAt && !b.dueAt) comparison = 0;
          else if (!a.dueAt) comparison = 1;
          else if (!b.dueAt) comparison = -1;
          else comparison = new Date(a.dueAt).getTime() - new Date(b.dueAt).getTime();
          break;
      }
      return sortDesc ? -comparison : comparison;
    });
  }, [allTasks, props.smartFilter, props.listId, showAssignedOnly, sortBy, sortDesc]);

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
      filtered.sort((a: any, b: any) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
      setAllTasks(filtered);
    }

    if (props.lfEnabled && !navigator.onLine) {
      await refreshFromLocal();
      return;
    }

    try {
      const [data, agentsData, membersData] = await Promise.all([
        api.tasks({ list_id: props.listId, limit: 4000 }),
        api.agents?.({ status: 'active' }).catch(() => ({ agents: [] })),
        api.workspaceMembers(200).catch(() => ({ members: [] }))
      ]);
      setAllTasks(data.tasks);
      setAgents(agentsData?.agents ?? []);
      setMembers(membersData?.members ?? []);
      if (props.lfEnabled) {
        await localfirst.open();
        for (const t of data.tasks ?? []) {
          if (t?.id) await localfirst.entityPut('task', t.id, t);
        }
      }
    } catch {
      if (props.lfEnabled) {
        await refreshFromLocal();
        return;
      }
      throw new Error('lists refresh failed');
    }
  }

  useEffect(() => {
    refresh().catch(() => {});
  }, [props.listId, props.inboxListId]);

  useEffect(() => {
    if (!props.event) return;
    if (props.event.type.startsWith('task.') || props.event.type.startsWith('list.') || props.event.type.startsWith('changeset.')) {
      refresh().catch(() => {});
    }
  }, [props.event?.id]);

  async function proposeAndMaybeApply(operations: any[]): Promise<{ changeset?: any; applied?: boolean } | undefined> {
    const idem = `ui_${Date.now()}_${Math.random().toString(16).slice(2)}`;

    if (props.lfEnabled && !navigator.onLine) {
      await localfirst.open();
      await localfirst.pendingAdd({ idempotency_key: idem, createdAt: Date.now(), operations });
      await localfirst.applyOperationsLocally(operations);
      props.toast({ kind: 'warn', message: '离线：已加入待同步队列' });
      await refresh().catch(() => {});
      return;
    }

    const { changeset } = await api.propose({
      idempotency_key: idem,
      operations
    });

    if (changeset.policyDecision === 'ALLOW') {
      await api.apply(changeset.id);
      props.toast({ kind: 'ok', message: '已应用' });
      await refresh();
      return { changeset, applied: true };
    }

    if (changeset.policyDecision === 'REQUIRE_APPROVAL') {
      props.toast({ kind: 'warn', message: '需要审批' });
      return { changeset, applied: false };
    }

    props.toast({ kind: 'error', message: '被策略拒绝' });
  }

  const filterLabels: Record<string, string> = {
    all: '智能清单',
    incomplete: '未完成',
    today: '今天',
    tomorrow: '明天',
    next7: '最近 7 天'
  };

  return (
    <div className="page">
      <div className="pageHeader">
        <div>
          <div className="h1">
            {props.listId
              ? `${props.lists.find((l: any) => l.id === props.listId)?.name || '未知区块'} · ${filterLabels[props.smartFilter]}`
              : `${filterLabels[props.smartFilter]} · 所有区块`
            }
            {showAssignedOnly && <span style={{ marginLeft: '8px', color: 'var(--kochiku)' }}>· 指派给我</span>}
          </div>
          <div className="muted">
            {tasks.length} 个任务 · {props.listId ? '当前区块' : '跨所有区块'}{showAssignedOnly ? ' · 仅显示指派任务' : ''}
          </div>
        </div>
        <button onClick={() => refresh().catch(() => {})}>刷新</button>
      </div>

      {/* 横向筛选菜单 */}
      <div style={{ display: 'flex', gap: '8px', marginBottom: '16px', alignItems: 'center', justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
          <span className="muted" style={{ fontSize: '13px' }}>筛选：</span>
          <button
            className={showAssignedOnly ? 'secondary active' : 'secondary'}
            onClick={() => setShowAssignedOnly(!showAssignedOnly)}
            style={{ fontSize: '13px', padding: '4px 12px' }}
          >
            {showAssignedOnly ? '✓ 指派给我' : '指派给我'}
          </button>
        </div>

        {/* 排序按钮 */}
        <div style={{ position: 'relative' }}>
          <button
            className="secondary"
            onClick={() => setShowSortMenu(!showSortMenu)}
            style={{ padding: '4px 8px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
            title="排序"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
              <path d="M3 6h6M3 12h4M3 18h2M18 5v14M18 5l-3 3M18 5l3 3M18 19l-3-3M18 19l3-3"/>
            </svg>
          </button>

          {/* 排序下拉菜单 */}
          {showSortMenu && (
            <>
              <div
                style={{
                  position: 'fixed',
                  top: 0,
                  left: 0,
                  right: 0,
                  bottom: 0,
                  zIndex: 999
                }}
                onClick={() => setShowSortMenu(false)}
              />
              <div
                style={{
                  position: 'absolute',
                  top: '100%',
                  right: 0,
                  marginTop: '4px',
                  background: 'var(--washi)',
                  border: '1px solid var(--washi-dark)',
                  borderRadius: '8px',
                  padding: '4px',
                  minWidth: '140px',
                  zIndex: 1000,
                  boxShadow: '0 4px 12px rgba(0,0,0,0.1)'
                }}
              >
                <div style={{ padding: '4px 8px', fontSize: '12px', color: 'var(--ink-faded)' }}>排序方式</div>
                <button
                  className={sortBy === 'priority' ? 'sideItem active' : 'sideItem'}
                  onClick={() => { setSortBy('priority'); setShowSortMenu(false); }}
                  style={{ width: '100%', textAlign: 'left', fontSize: '13px' }}
                >
                  优先级 {sortBy === 'priority' && (sortDesc ? '↓' : '↑')}
                </button>
                <button
                  className={sortBy === 'assignee' ? 'sideItem active' : 'sideItem'}
                  onClick={() => { setSortBy('assignee'); setShowSortMenu(false); }}
                  style={{ width: '100%', textAlign: 'left', fontSize: '13px' }}
                >
                  指派 {sortBy === 'assignee' && (sortDesc ? '↓' : '↑')}
                </button>
                <button
                  className={sortBy === 'dueAt' ? 'sideItem active' : 'sideItem'}
                  onClick={() => { setSortBy('dueAt'); setShowSortMenu(false); }}
                  style={{ width: '100%', textAlign: 'left', fontSize: '13px' }}
                >
                  截止时间 {sortBy === 'dueAt' && (sortDesc ? '↓' : '↑')}
                </button>
                <div style={{ borderTop: '1px solid var(--washi-dark)', margin: '4px 0' }} />
                <button
                  className="sideItem"
                  onClick={() => { setSortDesc(!sortDesc); setShowSortMenu(false); }}
                  style={{ width: '100%', textAlign: 'left', fontSize: '13px' }}
                >
                  {sortDesc ? '升序 ↑' : '降序 ↓'}
                </button>
              </div>
            </>
          )}
        </div>
      </div>

      {/* 任务创建 */}
      <div
        style={{
          padding: '16px 20px',
          background: 'var(--washi)',
          borderRadius: '20px',
          boxShadow: '0 4px 20px rgba(0, 0, 0, 0.08)',
          marginBottom: '16px',
          cursor: 'pointer',
          transition: 'box-shadow 0.2s ease, transform 0.1s ease'
        }}
        onClick={() => {
          setTitle('');
          setComposerOpen(true);
        }}
        onMouseEnter={(e) => {
          e.currentTarget.style.boxShadow = '0 6px 28px rgba(0, 0, 0, 0.12)';
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.boxShadow = '0 4px 20px rgba(0, 0, 0, 0.08)';
        }}
      >
        <div
          style={{
            color: 'var(--ink-ghost)',
            fontSize: '15px',
            display: 'flex',
            alignItems: 'center',
            gap: '10px'
          }}
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <circle cx="12" cy="12" r="10"/>
            <path d="M12 8v8M8 12h8"/>
          </svg>
          点击创建新任务...
        </div>
      </div>

      {/* 详细任务创建弹窗 */}
      <TaskComposer
        isOpen={composerOpen}
        onClose={() => setComposerOpen(false)}
        onSubmit={async (taskData) => {
          try {
            await proposeAndMaybeApply([
              {
                type: 'task.create',
                task: {
                  title: taskData.title,
                  description: taskData.description,
                  listId: taskData.listId,
                  dueAt: taskData.dueAt,
                  priority: taskData.priority,
                  assigneeUserId: taskData.assigneeUserId,
                  notifyUserId: taskData.notifyUserId,
                  agentAssignment: taskData.agentAssignment,
                  rrule: taskData.rrule,
                  sourceType: taskData.sourceType,
                  sourceRef: taskData.sourceRef
                }
              }
            ]);
            props.toast({ kind: 'ok', message: '任务已创建' });
          } catch (e: any) {
            props.toast({ kind: 'error', message: e?.error?.message ?? 'Error' });
          }
        }}
        lists={props.lists}
        members={members}
        agents={agents}
        defaultListId={props.listId}
      />

      <div className="table">
        {tasks.map((t) => (
          <div
            key={t.id}
            className="row taskRow"
            onClick={(e) => {
              // 只有在点击行本身时才触发选择，排除子元素的点击
              if (e.target === e.currentTarget || (e.target as HTMLElement).classList.contains('title')) {
                props.onSelect(t);
              }
            }}
            draggable
            onDragStart={(e) => {
              try {
                e.dataTransfer.setData(
                  'application/x-taskos',
                  JSON.stringify({
                    kind: 'task',
                    id: t.id,
                    title: t.title,
                    dueAt: t.dueAt,
                    estimatedMinutes: t.estimatedMinutes,
                    version: t.version
                  })
                );
                e.dataTransfer.effectAllowed = 'move';
              } catch {
                // ignore
              }
            }}
          >
            <span
              className={t.status === 'done' ? 'task-complete-btn completed' : 'task-complete-btn'}
              onClick={(e) => {
                e.stopPropagation();
                if (t.status === 'done') {
                  // 如果已完成，直接标记为未完成（无需确认）
                  proposeAndMaybeApply([
                    {
                      type: 'task.update',
                      taskId: t.id,
                      expectedVersion: t.version,
                      patch: { status: 'todo' }
                    }
                  ]).catch((err) => props.toast({ kind: 'error', message: err?.error?.message ?? 'Error' }));
                } else {
                  // 如果未完成，显示确认弹窗
                  setCompletingTask({ id: t.id, title: t.title, version: t.version });
                }
              }}
              title={t.status === 'done' ? '标记为未完成' : '完成任务'}
              role="button"
              tabIndex={0}
            >
              <span className={`task-checkbox ${t.status === 'done' ? 'checked' : ''}`} />
            </span>
            <div className={t.deletedAt ? 'title deleted' : t.status === 'done' ? 'title completed' : 'title'}>{t.title}</div>
            {/* 优先级和指派人容器 */}
            <div className="task-meta-badges">
              {t.priority !== null && t.priority !== undefined && (
                <span className={`task-priority-badge priority-p${4 - t.priority}`}>
                  P{4 - t.priority}
                </span>
              )}
              {/* Show assignee badge - either user or AI agent */}
              {(t.assigneeUserId || t.assignee_user_id) && (
                <span className="task-assignee-badge" title={`指派人: ${(t.assigneeUserId || t.assignee_user_id).slice(0, 8)}...`}>
                  我
                </span>
              )}
              {(t.assigneeAgentId || t.assignee_agent_id) && (
                <span
                  className="task-assignee-badge"
                  style={{ background: '#667eea', color: 'white' }}
                  title={`AI Agent: ${agents.find(a => a.id === (t.assigneeAgentId || t.assignee_agent_id))?.name || 'AI Agent'}`}
                >
                  AI
                </span>
              )}
            </div>
            <div className="due">
              {t.dueAt ? new Date(t.dueAt).toLocaleDateString() : <span className="muted">无截止日期</span>}
            </div>
            <div className="meta">v{t.version}</div>
            <span
              className="task-reschedule-btn"
              onClick={(e) => {
                e.stopPropagation();
                setEditingDueDate({ taskId: t.id, currentDueAt: t.dueAt });
              }}
              title={t.dueAt ? '改期' : '设置截止日期'}
              role="button"
              tabIndex={0}
            >
              延
            </span>
            <span
              className="task-delete-btn"
              onClick={(e) => {
                e.stopPropagation();
                proposeAndMaybeApply([
                  {
                    type: 'task.soft_delete',
                    taskId: t.id,
                    expectedVersion: t.version
                  }
                ]).catch((err) => props.toast({ kind: 'error', message: err?.error?.message ?? 'Error' }));
              }}
              title="删除任务"
              role="button"
              tabIndex={0}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" width="18" height="18">
                <polyline points="3 6 5 6 21 6"/>
                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
                <line x1="10" y1="11" x2="10" y2="17"/>
                <line x1="14" y1="11" x2="14" y2="17"/>
              </svg>
            </span>
          </div>
        ))}

        {tasks.length === 0 ? <div className="empty">暂无任务</div> : null}
      </div>

      {/* 日期选择弹窗 */}
      {editingDueDate && (
        <DueDatePicker
          currentDueAt={editingDueDate.currentDueAt}
          onConfirm={(dueAt) => {
            const task = allTasks.find((t: any) => t.id === editingDueDate.taskId);
            if (task) {
              proposeAndMaybeApply([
                {
                  type: 'task.update',
                  taskId: task.id,
                  expectedVersion: task.version,
                  patch: { dueAt }
                }
              ]).catch((err) => props.toast({ kind: 'error', message: err?.error?.message ?? 'Error' }));
            }
            setEditingDueDate(null);
          }}
          onCancel={() => setEditingDueDate(null)}
          onClear={() => {
            const task = allTasks.find((t: any) => t.id === editingDueDate.taskId);
            if (task) {
              proposeAndMaybeApply([
                {
                  type: 'task.update',
                  taskId: task.id,
                  expectedVersion: task.version,
                  patch: { dueAt: null }
                }
              ]).catch((err) => props.toast({ kind: 'error', message: err?.error?.message ?? 'Error' }));
            }
            setEditingDueDate(null);
          }}
        />
      )}

      {/* 确认完成任务弹窗 */}
      {completingTask && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(0,0,0,0.3)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 1000
          }}
          onClick={() => setCompletingTask(null)}
        >
          <div
            style={{
              background: 'var(--washi)',
              padding: '32px',
              borderRadius: '12px',
              boxShadow: '0 12px 40px rgba(0,0,0,0.2)',
              minWidth: '320px',
              textAlign: 'center'
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ marginBottom: '8px' }}>
              <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="var(--kochiku)" strokeWidth="2" style={{ margin: '0 auto' }}>
                <circle cx="12" cy="12" r="10"/>
                <path d="M8 12l3 3 5-6"/>
              </svg>
            </div>
            <div style={{ fontSize: '18px', fontWeight: 600, marginBottom: '8px', color: 'var(--ink-deep)' }}>
              确认完成任务？
            </div>
            <div style={{ fontSize: '14px', color: 'var(--ink-faded)', marginBottom: '24px' }}>
              "{completingTask.title}" 将被标记为已完成
            </div>
            <div style={{ display: 'flex', gap: '12px', justifyContent: 'center' }}>
              <button
                className="secondary"
                onClick={(e) => {
                  e.stopPropagation();
                  e.preventDefault();
                  setCompletingTask(null);
                }}
                style={{ minWidth: '100px' }}
              >
                取消
              </button>
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  e.preventDefault();
                  proposeAndMaybeApply([
                    {
                      type: 'task.update',
                      taskId: completingTask.id,
                      expectedVersion: completingTask.version,
                      patch: { status: 'done' }
                    }
                  ])
                    .then(() => {
                      props.toast({ kind: 'ok', message: '任务已完成' });
                      setCompletingTask(null);
                    })
                    .catch((err: any) => {
                      props.toast({ kind: 'error', message: err?.error?.message || '操作失败' });
                      setCompletingTask(null);
                    });
                }}
                style={{ minWidth: '100px', background: 'var(--kochiku)' }}
              >
                确认完成
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
