import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../../api/client';
import { Toast } from '../../hooks/useToasts';

type ReviewPageProps = {
  onSelect: (x: any) => void;
  toast: (t: { kind: Toast['kind']; message: string }) => void;
  currentUserId: string | null;
};

function normalizeRole(raw: any): string {
  const v = String(raw ?? '').trim().toLowerCase();
  if (v === 'owner' || v === 'admin') return 'boss';
  if (v === 'member' || v === 'staff') return 'employee';
  return v;
}

function isManagerLikeRole(raw: any): boolean {
  const role = normalizeRole(raw);
  return role === 'boss' || role === 'manager';
}

function isBossLikeRole(raw: any): boolean {
  const role = normalizeRole(raw);
  return role === 'boss';
}

function pickTaskField(task: any, camel: string, snake: string) {
  const camelValue = task?.[camel];
  if (camelValue !== undefined && camelValue !== null) return camelValue;
  return task?.[snake];
}

function toDate(value: any): Date | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function isTaskDeleted(task: any): boolean {
  return !!pickTaskField(task, 'deletedAt', 'deleted_at');
}

function isTaskOverdue(task: any, now: Date): boolean {
  if ((task?.status ?? '').toString() === 'done') return false;
  const due = toDate(pickTaskField(task, 'dueAt', 'due_at'));
  if (!due) return false;
  return due.getTime() < now.getTime();
}

function getRangeMeta(range: 'week' | 'month' | 'quarter') {
  const now = new Date();
  const start = new Date(now);
  if (range === 'week') {
    const day = start.getDay();
    const offset = day === 0 ? -6 : 1 - day;
    start.setDate(start.getDate() + offset);
  } else if (range === 'month') {
    start.setDate(1);
  } else {
    const quarterStartMonth = Math.floor(start.getMonth() / 3) * 3;
    start.setMonth(quarterStartMonth, 1);
  }
  start.setHours(0, 0, 0, 0);

  const days = Math.max(1, Math.ceil((now.getTime() - start.getTime()) / 86400000) + 1);
  const label = range === 'week' ? '本周' : range === 'month' ? '本月' : '本季';
  return { start, now, days, label };
}

export function ReviewPage(props: ReviewPageProps) {
  const [tasks, setTasks] = useState<any[]>([]);
  const [lists, setLists] = useState<any[]>([]);
  const [me, setMe] = useState<any>(null);
  const [timeRange, setTimeRange] = useState<'week' | 'month' | 'quarter'>('week');
  const [directManagedListIds, setDirectManagedListIds] = useState<Set<string>>(new Set());
  const [directManageLoading, setDirectManageLoading] = useState(false);
  const [managerDirectOnly, setManagerDirectOnly] = useState(true);
  const [aiWeeklyLoadingScope, setAiWeeklyLoadingScope] = useState<'mine' | 'boss' | null>(null);
  const [aiWeeklyReport, setAiWeeklyReport] = useState<string>('');
  const [aiWeeklyMeta, setAiWeeklyMeta] = useState<{ weekKey: string; model: string; generatedAt: string; scope: 'mine' | 'boss' } | null>(null);
  const [showAiWeeklyPanel, setShowAiWeeklyPanel] = useState(false);

  async function refresh() {
    try {
      const [meRes, tasksRes, listsRes] = await Promise.all([
        api.me().catch(() => ({ actor: null } as any)),
        api.tasks({ limit: 5000 }).catch(() => ({ tasks: [] as any[] })),
        api.lists().catch(() => ({ lists: [] as any[] }))
      ]);
      let actor = meRes.actor ?? null;
      if ((!actor || !actor.role) && props.currentUserId) {
        const membersRes = await api.workspaceMembers(200).catch(() => ({ members: [] as any[] }));
        const mine = (membersRes.members ?? []).find((m: any) => m?.user?.id === props.currentUserId);
        if (mine?.role) {
          actor = {
            ...(actor ?? {}),
            actorId: actor?.actorId ?? props.currentUserId,
            role: mine.role
          };
        }
      }
      if (actor?.role) {
        actor = { ...actor, role: normalizeRole(actor.role) };
      }
      setMe(actor);
      setTasks(tasksRes.tasks ?? []);
      const nextLists = listsRes.lists ?? [];
      setLists(nextLists);

      const canLoadDirect = isManagerLikeRole(actor?.role);
      if (canLoadDirect && actor?.actorId) {
        setDirectManageLoading(true);
        try {
          const memberships = await Promise.all(
            nextLists.map(async (list: any) => {
              const res = await api.listMembers(list.id).catch(() => ({ members: [] as any[] }));
              const mine = (res.members ?? []).find((m: any) => m?.user?.id === actor.actorId);
              return mine?.role === 'editor' ? list.id : null;
            })
          );
          setDirectManagedListIds(new Set(memberships.filter((x): x is string => !!x)));
        } finally {
          setDirectManageLoading(false);
        }
      } else {
        setDirectManagedListIds(new Set());
        setDirectManageLoading(false);
      }
    } catch {
      setTasks([]);
      setLists([]);
      setMe(null);
      setDirectManagedListIds(new Set());
      setDirectManageLoading(false);
    }
  }

  useEffect(() => {
    refresh().catch(() => {});
  }, []);

  async function runAiWeeklyReview(scope: 'mine' | 'boss' = 'mine') {
    if (aiWeeklyLoadingScope) return;
    setAiWeeklyLoadingScope(scope);
    try {
      const out = await api.aiWeeklyReview({ scope });
      setAiWeeklyReport(String(out.report ?? '').trim());
      setAiWeeklyMeta({
        weekKey: String(out.weekKey ?? ''),
        model: String(out.model ?? ''),
        generatedAt: String(out.generatedAt ?? ''),
        scope
      });
      setShowAiWeeklyPanel(true);
      props.toast({ kind: 'ok', message: scope === 'boss' ? 'BOSS AI 周复盘已生成' : 'AI 周复盘已生成' });
    } catch (e: any) {
      const code = String(e?.error?.code ?? '').toUpperCase();
      const msg = e?.error?.message ?? e?.message ?? '';
      if (code === 'RATE_LIMITED' || String(msg).includes('每周已生成过')) {
        props.toast({ kind: 'warn', message: '本周已生成过周复盘，请下周再操作。' });
      } else if (String(msg).includes('设置 > AI 设置') || code === 'BAD_REQUEST') {
        props.toast({ kind: 'warn', message: '请先到 设置 > AI 设置 配置并启用可用模型' });
      } else {
        props.toast({ kind: 'error', message: msg || 'AI 周复盘生成失败' });
      }
    } finally {
      setAiWeeklyLoadingScope(null);
    }
  }

  const aiWeeklyLoadingMine = aiWeeklyLoadingScope === 'mine';
  const aiWeeklyLoadingBoss = aiWeeklyLoadingScope === 'boss';
  const aiWeeklyLoadingAny = aiWeeklyLoadingScope !== null;
  const rangeMeta = useMemo(() => getRangeMeta(timeRange), [timeRange]);

  const myReview = useMemo(() => {
    const meId = me?.actorId ?? null;
    if (!meId) {
      return {
        totalCompleted: 0,
        periodCompleted: 0,
        avgPerDay: '0.0',
        totalInitiated: 0,
        overdueCount: 0,
        recentCompleted: [] as any[]
      };
    }

    const assignedToMe = tasks.filter((t) => pickTaskField(t, 'assigneeUserId', 'assignee_user_id') === meId && !isTaskDeleted(t));
    const completedByMe = assignedToMe
      .filter((t) => (t.status ?? '').toString() === 'done')
      .sort((a, b) => (toDate(pickTaskField(b, 'updatedAt', 'updated_at'))?.getTime() ?? 0) - (toDate(pickTaskField(a, 'updatedAt', 'updated_at'))?.getTime() ?? 0));
    const periodCompletedByMe = completedByMe.filter((t) => {
      const updated = toDate(pickTaskField(t, 'updatedAt', 'updated_at'));
      return !!updated && updated >= rangeMeta.start && updated <= rangeMeta.now;
    });
    const initiatedByMe = tasks.filter((t) => pickTaskField(t, 'createdBy', 'created_by') === meId && !isTaskDeleted(t));
    const overdueByMe = assignedToMe.filter((t) => isTaskOverdue(t, rangeMeta.now));

    return {
      totalCompleted: completedByMe.length,
      periodCompleted: periodCompletedByMe.length,
      avgPerDay: (periodCompletedByMe.length / rangeMeta.days).toFixed(1),
      totalInitiated: initiatedByMe.length,
      overdueCount: overdueByMe.length,
      recentCompleted: completedByMe.slice(0, 10)
    };
  }, [tasks, me, rangeMeta]);

  const managerPanel = useMemo(() => {
    const canView = isManagerLikeRole(me?.role);
    if (!canView) return { canView: false, isBoss: false, rows: [] as any[], summary: { totalCompleted: 0, periodCompleted: 0, avgPerDay: '0.0', overdueCount: 0 } };
    const isBoss = isBossLikeRole(me?.role);

    const visibleLists = (lists ?? []).filter((l) => !l.status || l.status === 'active' || l.status === 'completed');
    const filteredLists = isBoss
      ? visibleLists
      : managerDirectOnly
      ? visibleLists.filter((list) => directManagedListIds.has(list.id))
      : visibleLists;

    const wholeSpaceTasks = tasks.filter((t) => !isTaskDeleted(t));
    const wholeSpaceDone = wholeSpaceTasks.filter((t) => (t.status ?? '').toString() === 'done');
    const wholeSpacePeriodDone = wholeSpaceDone.filter((t) => {
      const updated = toDate(pickTaskField(t, 'updatedAt', 'updated_at'));
      return !!updated && updated >= rangeMeta.start && updated <= rangeMeta.now;
    });
    const wholeSpaceOverdue = wholeSpaceTasks.filter((t) => isTaskOverdue(t, rangeMeta.now));

    const rows = filteredLists
      .map((list) => {
        const listTasks = tasks.filter((t) => pickTaskField(t, 'listId', 'list_id') === list.id && !isTaskDeleted(t));
        const doneTasks = listTasks.filter((t) => (t.status ?? '').toString() === 'done');
        const periodDone = doneTasks.filter((t) => {
          const updated = toDate(pickTaskField(t, 'updatedAt', 'updated_at'));
          return !!updated && updated >= rangeMeta.start && updated <= rangeMeta.now;
        });
        const overdueTasks = listTasks.filter((t) => isTaskOverdue(t, rangeMeta.now));
        return {
          listId: list.id,
          listName: list.name ?? '未命名区块',
          totalCompleted: doneTasks.length,
          periodCompleted: periodDone.length,
          avgPerDay: (periodDone.length / rangeMeta.days).toFixed(1),
          overdueCount: overdueTasks.length
        };
      })
      .sort((a, b) => b.totalCompleted - a.totalCompleted || a.listName.localeCompare(b.listName));

    return {
      canView: true,
      isBoss,
      rows,
      summary: {
        totalCompleted: wholeSpaceDone.length,
        periodCompleted: wholeSpacePeriodDone.length,
        avgPerDay: (wholeSpacePeriodDone.length / rangeMeta.days).toFixed(1),
        overdueCount: wholeSpaceOverdue.length
      }
    };
  }, [tasks, lists, me, rangeMeta, managerDirectOnly, directManagedListIds]);

  return (
    <div className="page review-page" style={{ height: '100%', maxHeight: '100%', overflowY: 'hidden', overflowX: 'hidden', paddingBottom: 0, gap: '10px' }}>
      <div className="pageHeader">
        <div>
          <div className="h1">复盘</div>
          <div className="muted">回顾完成情况 · 持续改进</div>
        </div>
        <div className="actions">
          <button className={timeRange === 'week' ? 'active' : 'secondary'} onClick={() => setTimeRange('week')}>本周</button>
          <button className={timeRange === 'month' ? 'active' : 'secondary'} onClick={() => setTimeRange('month')}>本月</button>
          <button className={timeRange === 'quarter' ? 'active' : 'secondary'} onClick={() => setTimeRange('quarter')}>本季</button>
          <button onClick={() => refresh().catch(() => {})}>刷新</button>
        </div>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', marginBottom: '10px' }}>
        <div className="h2" style={{ marginBottom: 0 }}>我的复盘</div>
        <button className={aiWeeklyLoadingMine ? 'secondary' : 'active'} onClick={() => runAiWeeklyReview('mine').catch(() => {})} disabled={aiWeeklyLoadingAny} title="每周仅可生成一次">
          {aiWeeklyLoadingMine ? '生成中...' : 'AI辅助每周复盘'}
        </button>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, minmax(0, 1fr))', gap: '12px', marginBottom: '12px' }}>
        <div style={{ padding: '24px', background: 'var(--washi-aged)', borderRadius: '12px', textAlign: 'center' }}>
          <div style={{ fontSize: '36px', fontWeight: 600, color: 'var(--ink-full)', fontFamily: 'var(--font-serif)' }}>{myReview.totalCompleted}</div>
          <div className="muted" style={{ marginTop: '8px' }}>总完成任务</div>
        </div>
        <div style={{ padding: '24px', background: 'var(--washi-aged)', borderRadius: '12px', textAlign: 'center' }}>
          <div style={{ fontSize: '36px', fontWeight: 600, color: 'var(--kochiku)', fontFamily: 'var(--font-serif)' }}>{myReview.periodCompleted}</div>
          <div className="muted" style={{ marginTop: '8px' }}>{rangeMeta.label}完成</div>
        </div>
        <div style={{ padding: '24px', background: 'var(--washi-aged)', borderRadius: '12px', textAlign: 'center' }}>
          <div style={{ fontSize: '36px', fontWeight: 600, color: 'var(--sumi-blue)', fontFamily: 'var(--font-serif)' }}>{myReview.avgPerDay}</div>
          <div className="muted" style={{ marginTop: '8px' }}>日均完成</div>
        </div>
        <div style={{ padding: '24px', background: 'var(--washi-aged)', borderRadius: '12px', textAlign: 'center' }}>
          <div style={{ fontSize: '36px', fontWeight: 600, color: 'var(--ink-full)', fontFamily: 'var(--font-serif)' }}>{myReview.totalInitiated}</div>
          <div className="muted" style={{ marginTop: '8px' }}>总发起任务</div>
        </div>
        <div style={{ padding: '24px', background: 'var(--washi-aged)', borderRadius: '12px', textAlign: 'center' }}>
          <div style={{ fontSize: '36px', fontWeight: 600, color: 'var(--warn-ink)', fontFamily: 'var(--font-serif)' }}>{myReview.overdueCount}</div>
          <div className="muted" style={{ marginTop: '8px' }}>超时任务</div>
        </div>
      </div>

      {managerPanel.canView ? (
        <div className="block" style={{ marginTop: '12px' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '10px', gap: '12px' }}>
            <div className="h2">{managerPanel.isBoss ? 'BOSS 面板（整个空间复盘）' : '管理者面板（区块复盘）'}</div>
            {managerPanel.isBoss ? (
              <button className={aiWeeklyLoadingBoss ? 'secondary' : 'active'} onClick={() => runAiWeeklyReview('boss').catch(() => {})} disabled={aiWeeklyLoadingAny} title="每周仅可生成一次">
                {aiWeeklyLoadingBoss ? '生成中...' : 'AI辅助每周复盘'}
              </button>
            ) : (
              <label className="small muted" style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', cursor: 'pointer' }}>
                <input type="checkbox" checked={managerDirectOnly} onChange={(e) => setManagerDirectOnly(e.target.checked)} />
                只看我有直接管理权限的区块
              </label>
            )}
          </div>
          {directManageLoading ? <div className="small muted" style={{ marginBottom: '8px' }}>正在加载区块权限...</div> : null}
          {managerPanel.isBoss ? (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: '12px', marginBottom: '12px' }}>
              <div style={{ padding: '20px', background: 'var(--washi-aged)', borderRadius: '12px', textAlign: 'center' }}>
                <div style={{ fontSize: '32px', fontWeight: 600, color: 'var(--ink-full)', fontFamily: 'var(--font-serif)' }}>{managerPanel.summary.totalCompleted}</div>
                <div className="muted" style={{ marginTop: '8px' }}>总完成任务</div>
              </div>
              <div style={{ padding: '20px', background: 'var(--washi-aged)', borderRadius: '12px', textAlign: 'center' }}>
                <div style={{ fontSize: '32px', fontWeight: 600, color: 'var(--kochiku)', fontFamily: 'var(--font-serif)' }}>{managerPanel.summary.periodCompleted}</div>
                <div className="muted" style={{ marginTop: '8px' }}>{rangeMeta.label}完成</div>
              </div>
              <div style={{ padding: '20px', background: 'var(--washi-aged)', borderRadius: '12px', textAlign: 'center' }}>
                <div style={{ fontSize: '32px', fontWeight: 600, color: 'var(--sumi-blue)', fontFamily: 'var(--font-serif)' }}>{managerPanel.summary.avgPerDay}</div>
                <div className="muted" style={{ marginTop: '8px' }}>日均完成</div>
              </div>
              <div style={{ padding: '20px', background: 'var(--washi-aged)', borderRadius: '12px', textAlign: 'center' }}>
                <div style={{ fontSize: '32px', fontWeight: 600, color: 'var(--warn-ink)', fontFamily: 'var(--font-serif)' }}>{managerPanel.summary.overdueCount}</div>
                <div className="muted" style={{ marginTop: '8px' }}>超时任务</div>
              </div>
            </div>
          ) : null}
          <div className="table">
            <div className="row" style={{ gridTemplateColumns: 'minmax(0, 1fr) 120px 120px 120px 120px', cursor: 'default' }}>
              <div className="meta" style={{ fontWeight: 600 }}>区块</div>
              <div className="meta" style={{ fontWeight: 600 }}>总完成任务</div>
              <div className="meta" style={{ fontWeight: 600 }}>{rangeMeta.label}完成</div>
              <div className="meta" style={{ fontWeight: 600 }}>日均完成</div>
              <div className="meta" style={{ fontWeight: 600 }}>超时任务</div>
            </div>
            {managerPanel.rows.slice(0, 8).map((row) => (
              <div key={row.listId} className="row" style={{ gridTemplateColumns: 'minmax(0, 1fr) 120px 120px 120px 120px' }}>
                <div className="title">{row.listName}</div>
                <div className="meta">{row.totalCompleted}</div>
                <div className="meta">{row.periodCompleted}</div>
                <div className="meta">{row.avgPerDay}</div>
                <div className="meta">{row.overdueCount}</div>
              </div>
            ))}
            {managerPanel.rows.length === 0 ? <div className="empty">暂无可复盘区块</div> : null}
          </div>
        </div>
      ) : null}

      <div className="block">
        <div className="h2" style={{ marginBottom: '10px' }}>最近完成的任务</div>
        <div className="table">
          {myReview.recentCompleted.slice(0, 4).map((t) => (
            <div key={t.id} className="row" onClick={() => props.onSelect(t)} style={{ cursor: 'pointer', gridTemplateColumns: 'minmax(0, 1fr) 120px 120px' }}>
              <div className="title" style={{ whiteSpace: 'normal', overflow: 'visible', textOverflow: 'clip', lineHeight: 1.5 }}>{t.title}</div>
              <div className="meta">{lists.find((l) => l.id === pickTaskField(t, 'listId', 'list_id'))?.name || '-'}</div>
              <div className="meta">
                {pickTaskField(t, 'updatedAt', 'updated_at') ? new Date(pickTaskField(t, 'updatedAt', 'updated_at')).toLocaleDateString() : '-'}
              </div>
            </div>
          ))}
          {myReview.recentCompleted.length === 0 ? <div className="empty">暂无已完成任务</div> : null}
        </div>
      </div>

      {showAiWeeklyPanel ? (
        <div style={{ position: 'fixed', top: '84px', right: '16px', bottom: '16px', width: 'min(560px, calc(100vw - 32px))', background: 'var(--washi-aged)', border: '1px solid var(--washi-dark)', borderRadius: '12px', boxShadow: '0 8px 24px rgba(0,0,0,0.12)', zIndex: 30, display: 'flex', flexDirection: 'column' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '12px 14px', borderBottom: '1px solid var(--washi-dark)' }}>
            <div>
              <div className="h2" style={{ marginBottom: 0 }}>{aiWeeklyMeta?.scope === 'boss' ? 'AI 每周复盘（BOSS）' : 'AI 每周复盘（我的）'}</div>
              <div className="small muted">
                {aiWeeklyMeta ? `${aiWeeklyMeta.weekKey} · ${aiWeeklyMeta.model} · ${new Date(aiWeeklyMeta.generatedAt).toLocaleString()}` : '本周'}
              </div>
            </div>
            <button className="secondary" onClick={() => setShowAiWeeklyPanel(false)}>关闭</button>
          </div>
          <div style={{ padding: '14px', overflow: 'auto', whiteSpace: 'pre-wrap', lineHeight: 1.65, fontSize: '14px' }}>
            {aiWeeklyReport || '暂无复盘内容'}
          </div>
        </div>
      ) : null}
    </div>
  );
}
