import React, { useEffect, useMemo, useState } from 'react';
import type { Toast } from '../../hooks/useToasts';
import { api } from '../../api/client';
import { localfirst } from '../../localfirst/localfirst';
import { TaskComposer } from '../../components/TaskComposer';
import { DueDatePicker } from '../../components/DueDatePicker';
import { taskDisplayTitle } from '../taskBrief';

function memberPrimaryName(member: any) {
  return member?.displayName?.trim() || member?.user?.displayName || member?.user?.email || '未命名成员';
}

function taskPrimaryTitle(task: any) {
  const title = typeof task?.title === 'string' ? task.title.trim() : '';
  if (title) return title;
  return taskDisplayTitle(task);
}

function taskBriefSummary(task: any) {
  const brief = typeof task?.briefTitle === 'string' ? task.briefTitle.trim() : typeof task?.brief_title === 'string' ? task.brief_title.trim() : '';
  const title = taskPrimaryTitle(task);
  if (brief && brief !== title) return brief;
  const description = typeof task?.description === 'string' ? task.description.trim().split(/\r?\n/)[0]?.trim() : '';
  if (description && description !== title) return description;
  return '';
}

function pickTaskField(task: any, ...keys: string[]) {
  for (const key of keys) {
    const value = task?.[key];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return null;
}

export function ListsPage(props: {
  listId: string | null;
  inboxListId: string | null;
  lists: any[];
  smartFilter: 'all' | 'incomplete' | 'today' | 'tomorrow' | 'next7';
  onSelect: (x: any) => void;
  toast: (t: { kind: Toast['kind']; message: string }) => void;
  event: { id: number; type: string; data: any } | null;
  lfEnabled: boolean;
  currentUserId?: string | null;
}) {
  const [allTasks, setAllTasks] = useState<any[]>([]);
  const [agents, setAgents] = useState<any[]>([]);
  const [members, setMembers] = useState<any[]>([]);
  const [composerOpen, setComposerOpen] = useState(false);
  const [showAssignedOnly, setShowAssignedOnly] = useState(false);
  const [sortBy, setSortBy] = useState<'priority' | 'assignee' | 'dueAt'>('dueAt');
  const [sortDesc, setSortDesc] = useState(false);
  const [showSortMenu, setShowSortMenu] = useState(false);
  const [editingDueDate, setEditingDueDate] = useState<{ taskId: string; currentDueAt: string | null } | null>(null);
  const [completingTask, setCompletingTask] = useState<{ id: string; title: string; version: number } | null>(null);
  const composerDefaultListId = props.listId ?? props.inboxListId ?? props.lists?.[0]?.id ?? null;
  const isScheduleView = props.smartFilter === 'today' || props.smartFilter === 'tomorrow' || props.smartFilter === 'next7';
  const isIncompleteView = props.smartFilter === 'incomplete';

  function taskDueIso(task: any) {
    return pickTaskField(task, 'dueAt', 'due_at');
  }

  function taskCompletedIso(task: any) {
    return pickTaskField(task, 'completedAt', 'completed_at');
  }

  function localDayStartMs(value: string | Date | null | undefined) {
    if (!value) return null;
    const d = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(d.getTime())) return null;
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  }

  function assigneeLabel(task: any) {
    const assigneeUserId = task.assigneeUserId || task.assignee_user_id;
    if (!assigneeUserId) return null;
    const matchedMember = members.find((member: any) => member?.user?.id === assigneeUserId);
    return matchedMember ? memberPrimaryName(matchedMember) : String(assigneeUserId);
  }

  // Filter tasks based on smartFilter, listId, and assigned filter
  const tasks = useMemo(() => {
    const now = new Date();
    const todayStartMs = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const tomorrowStartMs = todayStartMs + 24 * 60 * 60 * 1000;
    const dayAfterTomorrowStartMs = tomorrowStartMs + 24 * 60 * 60 * 1000;
    const next7EndMs = todayStartMs + 7 * 24 * 60 * 60 * 1000;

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
          if (t.status === 'done' || t.status === 'canceled') return false;
          const scheduledDayMs = localDayStartMs(taskDueIso(t));
          return scheduledDayMs !== null && scheduledDayMs === todayStartMs;
        }
        case 'tomorrow': {
          if (t.status === 'done' || t.status === 'canceled') return false;
          const scheduledDayMs = localDayStartMs(taskDueIso(t));
          return scheduledDayMs !== null && scheduledDayMs === tomorrowStartMs;
        }
        case 'next7': {
          if (t.status === 'done' || t.status === 'canceled') return false;
          const scheduledDayMs = localDayStartMs(taskDueIso(t));
          return scheduledDayMs !== null && scheduledDayMs >= todayStartMs && scheduledDayMs < next7EndMs;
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

  const currentListName = props.listId
    ? props.lists.find((l: any) => l.id === props.listId)?.name || '未知区块'
    : 'Workspace';
  const pageTitle = props.listId ? `${currentListName} · ${filterLabels[props.smartFilter]}` : `${filterLabels[props.smartFilter]} · 所有区块`;
  const activeTaskCount = tasks.filter((t: any) => t.status !== 'done' && t.status !== 'canceled').length;
  const completedTaskCount = allTasks.filter((t: any) => {
    if (t.status !== 'done') return false;
    if (props.listId && t.listId !== props.listId) return false;
    const completedDayMs = localDayStartMs(taskCompletedIso(t));
    return completedDayMs !== null && completedDayMs === localDayStartMs(new Date());
  }).length;
  const overdueCount = tasks.filter((t: any) => {
    if (!t?.dueAt || t.status === 'done' || t.status === 'canceled') return false;
    const due = new Date(t.dueAt).getTime();
    return Number.isFinite(due) && due < Date.now();
  }).length;
  const relatedP1Tasks = tasks
    .filter((t: any) => {
      if (t.status === 'done' || t.status === 'canceled') return false;
      if (Number(t?.priority ?? 0) !== 3) return false;
      const meId = props.currentUserId ?? null;
      if (!meId) return false;
      const assigneeUserId = pickTaskField(t, 'assigneeUserId', 'assignee_user_id');
      const createdBy = pickTaskField(t, 'createdBy', 'created_by');
      const notifyUserId = pickTaskField(t, 'notifyUserId', 'notify_user_id');
      return assigneeUserId === meId || createdBy === meId || notifyUserId === meId;
    })
    .slice()
    .sort((a: any, b: any) => {
      const dueA = a?.dueAt ? new Date(a.dueAt).getTime() : Number.POSITIVE_INFINITY;
      const dueB = b?.dueAt ? new Date(b.dueAt).getTime() : Number.POSITIVE_INFINITY;
      if (dueA !== dueB) return dueA - dueB;
      return String(b?.updatedAt ?? '').localeCompare(String(a?.updatedAt ?? ''));
    });
  const focusTasks = relatedP1Tasks.slice(0, 3);
  const pendingTasks = tasks.filter((t: any) => t.status !== 'done' && t.status !== 'canceled');
  const doneTasks = tasks.filter((t: any) => {
    if (t.status !== 'done') return false;
    const completedDayMs = localDayStartMs(taskCompletedIso(t));
    return completedDayMs !== null && completedDayMs === localDayStartMs(new Date());
  });
  const incompleteRelationBuckets = useMemo(() => {
    const buckets = {
      assigned: [] as any[],
      created: [] as any[],
      notify: [] as any[]
    };

    if (!isIncompleteView) return buckets;

    const meId = props.currentUserId ?? null;
    if (!meId) return buckets;

    for (const task of allTasks) {
      if (!task) continue;
      if (props.listId && task.listId !== props.listId) continue;
      if (task.status === 'done' || task.status === 'canceled') continue;

      const relation = relationLabel(task);
      if (relation === '指派给我') buckets.assigned.push(task);
      else if (relation === '我创建的') buckets.created.push(task);
      else if (relation === '提醒我') buckets.notify.push(task);
    }

    const sortBucket = (rows: any[]) =>
      rows.slice().sort((a: any, b: any) => {
        const pa = Number.isFinite(a?.priority) ? Number(a.priority) : 0;
        const pb = Number.isFinite(b?.priority) ? Number(b.priority) : 0;
        if (pa !== pb) return pb - pa;
        const da = a?.dueAt ? new Date(a.dueAt).getTime() : Number.POSITIVE_INFINITY;
        const db = b?.dueAt ? new Date(b.dueAt).getTime() : Number.POSITIVE_INFINITY;
        if (da !== db) return da - db;
        return String(b?.updatedAt ?? '').localeCompare(String(a?.updatedAt ?? ''));
      });

    return {
      assigned: sortBucket(buckets.assigned),
      created: sortBucket(buckets.created),
      notify: sortBucket(buckets.notify)
    };
  }, [allTasks, isIncompleteView, props.currentUserId, props.listId]);
  const scheduleBuckets = useMemo(() => {
    const buckets = {
      morning: [] as any[],
      afternoon: [] as any[],
      evening: [] as any[]
    };

    if (!isScheduleView) return buckets;

    for (const task of tasks) {
      if (task.status === 'done' || task.status === 'canceled') continue;
      if (!isRelatedToMe(task)) continue;
      const raw = taskDueIso(task);
      if (!raw) continue;
      const dt = new Date(raw);
      if (Number.isNaN(dt.getTime())) continue;
      const hour = dt.getHours();
      const key = hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening';
      buckets[key as keyof typeof buckets].push(task);
    }

    const sortBucket = (rows: any[]) =>
      rows.slice().sort((a: any, b: any) => {
        const pa = Number.isFinite(a?.priority) ? Number(a.priority) : 0;
        const pb = Number.isFinite(b?.priority) ? Number(b.priority) : 0;
        if (pa !== pb) return pb - pa;
        const da = a?.dueAt ? new Date(a.dueAt).getTime() : Number.POSITIVE_INFINITY;
        const db = b?.dueAt ? new Date(b.dueAt).getTime() : Number.POSITIVE_INFINITY;
        if (da !== db) return da - db;
        return String(b?.updatedAt ?? '').localeCompare(String(a?.updatedAt ?? ''));
      });

    return {
      morning: sortBucket(buckets.morning),
      afternoon: sortBucket(buckets.afternoon),
      evening: sortBucket(buckets.evening)
    };
  }, [tasks, isScheduleView, props.currentUserId]);

  function relationLabel(task: any) {
    const meId = props.currentUserId ?? null;
    const assigneeUserId = pickTaskField(task, 'assigneeUserId', 'assignee_user_id');
    const notifyUserId = pickTaskField(task, 'notifyUserId', 'notify_user_id');
    const createdBy = pickTaskField(task, 'createdBy', 'created_by');
    if (assigneeUserId === meId) return '指派给我';
    if (notifyUserId === meId) return '提醒我';
    if (createdBy === meId) return '我创建的';
    return '与我相关';
  }

  function isRelatedToMe(task: any) {
    const meId = props.currentUserId ?? null;
    if (!meId) return false;
    const assigneeUserId = pickTaskField(task, 'assigneeUserId', 'assignee_user_id');
    const notifyUserId = pickTaskField(task, 'notifyUserId', 'notify_user_id');
    const createdBy = pickTaskField(task, 'createdBy', 'created_by');
    return assigneeUserId === meId || notifyUserId === meId || createdBy === meId;
  }

  function dueLabel(dueAt: string | null | undefined) {
    if (!dueAt) return '无截止日期';
    const due = new Date(dueAt);
    if (Number.isNaN(due.getTime())) return '无截止日期';
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const tomorrowStart = todayStart + 24 * 60 * 60 * 1000;
    const dueDay = new Date(due.getFullYear(), due.getMonth(), due.getDate()).getTime();
    if (dueDay === todayStart) return '今天';
    if (dueDay === tomorrowStart) return '明天';
    return due.toLocaleDateString();
  }

  function listChipLabel(task: any) {
    const matched = props.lists.find((list: any) => list.id === task.listId);
    return matched?.name || currentListName;
  }

  function renderTaskCard(t: any) {
    return (
      <div
        key={t.id}
        className="taskCard"
        onClick={() => props.onSelect(t)}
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
        <div className="taskCardCheckColumn">
          <span
            className={t.status === 'done' ? 'task-complete-btn completed' : 'task-complete-btn'}
            onClick={(e) => {
              e.stopPropagation();
              if (t.status === 'done') {
                proposeAndMaybeApply([
                  {
                    type: 'task.update',
                    taskId: t.id,
                    expectedVersion: t.version,
                    patch: { status: 'todo' }
                  }
                ]).catch((err) => props.toast({ kind: 'error', message: err?.error?.message ?? 'Error' }));
              } else {
                setCompletingTask({ id: t.id, title: t.title, version: t.version });
              }
            }}
            title={t.status === 'done' ? '标记为未完成' : '完成任务'}
            role="button"
            tabIndex={0}
          >
            <span className={`task-checkbox ${t.status === 'done' ? 'checked' : ''}`} />
          </span>
        </div>

        <div className="taskCardBody">
          <div className="taskCardTitleRow">
            <div className={t.deletedAt ? 'title deleted' : t.status === 'done' ? 'title completed' : 'title'}>
              {taskPrimaryTitle(t)}
            </div>
            <div className="taskCardActions">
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
          </div>

          {taskBriefSummary(t) ? <div className="taskCardBrief">{taskBriefSummary(t)}</div> : null}

          <div className="taskCardMetaRow">
            {t.priority !== null && t.priority !== undefined && (
              <span className={`task-priority-badge priority-p${4 - t.priority}`}>
                P{4 - t.priority}
              </span>
            )}
            {(t.assigneeUserId || t.assignee_user_id) && (
              <span className="taskCardMetaItem" title={`指派人: ${assigneeLabel(t) || (t.assigneeUserId || t.assignee_user_id)}`}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                  <path d="M20 21a8 8 0 1 0-16 0"/>
                  <circle cx="12" cy="7" r="4"/>
                </svg>
                {assigneeLabel(t)}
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
            <span className="taskCardMetaItem">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                <rect x="3" y="4" width="18" height="17" rx="2"/>
                <path d="M8 2v4M16 2v4M3 10h18"/>
              </svg>
              {dueLabel(t.dueAt)}
            </span>
            <span className="taskCardPill subtle">{listChipLabel(t)}</span>
            <span className="taskCardPill">v{t.version}</span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="page listsWorkspace">
      <div className="listsHero">
        <div className="listsHeroCopy">
          <div className="listsEyebrow">空间</div>
          <div className="h1">
            {pageTitle}
            {showAssignedOnly && <span style={{ marginLeft: '8px', color: 'var(--kochiku)' }}>· 指派给我</span>}
          </div>
        </div>
      </div>

      <div className="listsToolbar">
        <div className="listsToolbarGroup">
          <span className="muted" style={{ fontSize: '13px' }}>筛选</span>
          <button
            className={showAssignedOnly ? 'secondary active' : 'secondary'}
            onClick={() => setShowAssignedOnly(!showAssignedOnly)}
            style={{ fontSize: '13px', padding: '6px 14px' }}
          >
            {showAssignedOnly ? '✓ 指派给我' : '指派给我'}
          </button>
          <span className="listsToolbarChip">{activeTaskCount} 进行中</span>
          {overdueCount > 0 ? <span className="listsToolbarChip danger">{overdueCount} 已逾期</span> : null}
        </div>

        <div style={{ position: 'relative', display: 'flex', alignItems: 'center', gap: '8px' }}>
          <button
            onClick={() => setComposerOpen(true)}
            style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', padding: '6px 14px' }}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M12 5v14M5 12h14"/>
            </svg>
            创建
          </button>
          <button
            className="secondary"
            onClick={() => refresh().catch(() => {})}
            style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', padding: '6px 14px' }}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
              <path d="M21 12a9 9 0 1 1-2.64-6.36"/>
              <path d="M21 3v6h-6"/>
            </svg>
            刷新
          </button>
          <button
            className="secondary"
            onClick={() => setShowSortMenu(!showSortMenu)}
            style={{ padding: '6px 10px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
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
                  listId: taskData.listId ?? composerDefaultListId,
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
            if (taskData.remindOffsetMinutes != null && taskData.dueAt) {
              try {
                const recent = await api.tasks({
                  list_id: taskData.listId ?? composerDefaultListId,
                  q: taskData.title,
                  limit: 20
                });
                const createdTask = (recent.tasks ?? [])
                  .filter((task: any) =>
                    !task.deletedAt &&
                    String(task.title ?? '').trim() === String(taskData.title ?? '').trim() &&
                    String(task.dueAt ?? '') === String(taskData.dueAt ?? '')
                  )
                  .sort((a: any, b: any) => new Date(b.createdAt ?? 0).getTime() - new Date(a.createdAt ?? 0).getTime())[0];

                if (createdTask?.id) {
                  const reminderIdem = `ui_list_reminder_${Date.now()}_${Math.random().toString(16).slice(2)}`;
                  const reminderProposal = await api.propose({
                    idempotency_key: reminderIdem,
                    operations: [{
                      type: 'reminder.create',
                      taskId: createdTask.id,
                      kind: 'relative_due',
                      offsetMinutes: Number(taskData.remindOffsetMinutes),
                      tzid: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
                    }]
                  });
                  if (reminderProposal.changeset?.policyDecision === 'ALLOW') {
                    await api.apply(reminderProposal.changeset.id);
                  }
                }
              } catch {
                // ignore reminder follow-up failures
              }
            }
            props.toast({ kind: 'ok', message: '任务已创建' });
          } catch (e: any) {
            props.toast({ kind: 'error', message: e?.error?.message ?? '创建任务失败' });
          }
        }}
        lists={props.lists}
        members={members}
        agents={agents}
        defaultListId={composerDefaultListId}
        currentUserId={props.currentUserId}
      />

      {isScheduleView ? (
        <div className="listsBodyGrid" style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '12px' }}>
          {([
            { key: 'morning', title: '上午', items: scheduleBuckets.morning },
            { key: 'afternoon', title: '下午', items: scheduleBuckets.afternoon },
            { key: 'evening', title: '晚上', items: scheduleBuckets.evening }
          ] as const).map((bucket) => (
            <section key={bucket.key} className="listsTaskSection">
              <div className="listsSectionHeader">
                <div>
                  <div className="listsSectionTitle">{bucket.title}</div>
                  <div className="listsSectionSubtle">{bucket.items.length} 项</div>
                </div>
              </div>
              <div className="taskCardList">
                {bucket.items.map((t) => renderTaskCard(t))}
                {bucket.items.length === 0 ? <div className="empty">暂无{bucket.title}任务</div> : null}
              </div>
            </section>
          ))}
        </div>
      ) : isIncompleteView ? (
        <div className="listsBodyGrid" style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '12px' }}>
          {([
            { key: 'assigned', title: '指派给我', items: incompleteRelationBuckets.assigned },
            { key: 'created', title: '我创建的', items: incompleteRelationBuckets.created },
            { key: 'notify', title: '通知我', items: incompleteRelationBuckets.notify }
          ] as const).map((bucket) => (
            <section key={bucket.key} className="listsTaskSection">
              <div className="listsSectionHeader">
                <div>
                  <div className="listsSectionTitle">{bucket.title}</div>
                  <div className="listsSectionSubtle">{bucket.items.length} 项</div>
                </div>
              </div>
              <div className="taskCardList">
                {bucket.items.map((t) => renderTaskCard(t))}
                {bucket.items.length === 0 ? <div className="empty">暂无{bucket.title}任务</div> : null}
              </div>
            </section>
          ))}
        </div>
      ) : (
        <div className="listsBodyGrid">
          <div className="listsTaskColumns">
            <section className="listsTaskSection">
              <div className="listsSectionHeader">
                <div>
                  <div className="listsSectionTitle">未完成</div>
                  <div className="listsSectionSubtle">{pendingTasks.length} 项</div>
                </div>
              </div>
              <div className="taskCardList">
                {pendingTasks.map((t) => renderTaskCard(t))}
                {pendingTasks.length === 0 ? <div className="empty">暂无未完成任务</div> : null}
              </div>
            </section>

            <section className="listsTaskSection">
              <div className="listsSectionHeader">
                <div>
                  <div className="listsSectionTitle">已完成</div>
                  <div className="listsSectionSubtle">{doneTasks.length} 项</div>
                </div>
              </div>
              <div className="taskCardList">
                {doneTasks.map((t) => renderTaskCard(t))}
                {doneTasks.length === 0 ? <div className="empty">暂无已完成任务</div> : null}
              </div>
            </section>
          </div>

          {!isScheduleView && !isIncompleteView ? (
            <div className="listsInsightsGrid">
              <div className="listsInsightCard accent">
                <div className="listsEyebrow">Current Focus</div>
                <div className="listsInsightTitle">与你相关的 P1 任务</div>
                <div className="listsInsightText">
                  {relatedP1Tasks.length > 0 ? `当前有 ${relatedP1Tasks.length} 项需要优先推进。` : '当前没有与你相关的 P1 任务。'}
                </div>
                <div className="listsFocusList">
                  {focusTasks.map((task) => (
                    <div key={task.id} className="listsFocusItem" onClick={() => props.onSelect(task)} role="button" tabIndex={0}>
                      <div className="listsFocusItemTop">
                        <span className="listsFocusPill">P1</span>
                        <span className="listsFocusRelation">{relationLabel(task)}</span>
                      </div>
                      <div className="listsFocusItemTitle">{taskPrimaryTitle(task)}</div>
                      {taskBriefSummary(task) ? <div className="listsFocusItemBrief">{taskBriefSummary(task)}</div> : null}
                      <div className="listsFocusMeta">
                        <span>{dueLabel(task.dueAt)}</span>
                        <span>{listChipLabel(task)}</span>
                      </div>
                    </div>
                  ))}
                  {focusTasks.length === 0 ? <div className="listsFocusEmpty">没有需要放进当前焦点卡的任务。</div> : null}
                </div>
                <button
                  onClick={() => setShowAssignedOnly((prev) => !prev)}
                  className="secondary"
                  style={{ width: 'fit-content' }}
                >
                  {showAssignedOnly ? '查看全部任务' : '聚焦我的任务'}
                </button>
              </div>
              <div className="listsInsightCard compact">
                <div className="listsInsightIcon">
                  <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
                    <path d="M3 17l6-6 4 4 7-7"/>
                    <path d="M14 8h6v6"/>
                  </svg>
                </div>
                <div className="listsInsightTitle">效率概览</div>
                <div className="listsInsightText">
                  已完成 {completedTaskCount} 项，当前活跃 {activeTaskCount} 项{overdueCount > 0 ? `，其中逾期 ${overdueCount} 项` : '，节奏稳定'}。
                </div>
              </div>
            </div>
          ) : null}
        </div>
      )}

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
