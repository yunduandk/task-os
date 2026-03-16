import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { Toast } from '../../hooks/useToasts';
import { api } from '../../api/client';
import { localfirst } from '../../localfirst/localfirst';
import { Modal } from '../../components/Modal';
import { DayTimeline, useWorkHours } from './CalendarPage';

export function TodayPage(props: {
  onSelect: (x: any) => void;
  toast: (t: { kind: Toast['kind']; message: string }) => void;
  event: { id: number; type: string; data: any } | null;
  lfEnabled: boolean;
}) {
  const nav = useNavigate();
  const wh = useWorkHours();
  const [timeBlocks, setTimeBlocks] = useState<any[]>([]);
  const [todayTasks, setTodayTasks] = useState<any[]>([]);
  const [preview, setPreview] = useState<{
    kind: 'plan_today';
    title: string;
    taskList: Array<{ id: string; title: string; priority: number; dueAt: string | null }>;
    request?: any;
  } | null>(null);

  function sortTodayTasks(rows: any[]) {
    return rows
      .slice()
      .sort((a: any, b: any) => {
        const pa = Number.isFinite(a?.priority) ? Number(a.priority) : 0;
        const pb = Number.isFinite(b?.priority) ? Number(b.priority) : 0;
        if (pa !== pb) return pb - pa;
        const da = a?.dueAt ? new Date(a.dueAt).getTime() : Number.POSITIVE_INFINITY;
        const db = b?.dueAt ? new Date(b.dueAt).getTime() : Number.POSITIVE_INFINITY;
        if (da !== db) return da - db;
        return String(b?.updatedAt ?? '').localeCompare(String(a?.updatedAt ?? ''));
      });
  }

  async function refreshFromLocal(start: Date, end: Date) {
    await localfirst.open();
    const allBlocks = await localfirst.entitiesByType('time_block');
    const allTasks = await localfirst.entitiesByType('task');

    const startMs = start.getTime();
    const endMs = end.getTime();

    const tbRows = (allBlocks ?? []).filter((b: any) => {
      if (!b?.startAt || !b?.endAt) return false;
      const s = new Date(b.startAt).getTime();
      const e = new Date(b.endAt).getTime();
      if (!Number.isFinite(s) || !Number.isFinite(e)) return false;
      return e >= startMs && s <= endMs;
    });
    tbRows.sort((a: any, b: any) => (a.startAt ?? '').localeCompare(b.startAt ?? ''));
    setTimeBlocks(tbRows);

    const dueRows = (allTasks ?? []).filter((t: any) => {
      if (!t || t.deletedAt) return false;
      if (t.status === 'done' || t.status === 'draft' || t.status === 'canceled') return false;
      if (!t.dueAt) return false;
      const ms = new Date(t.dueAt).getTime();
      return Number.isFinite(ms) && ms >= startMs && ms <= endMs;
    });
    setTodayTasks(sortTodayTasks(dueRows));
  }

  async function refresh() {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const end = new Date();
    end.setHours(23, 59, 59, 999);

    if (props.lfEnabled && !navigator.onLine) {
      await refreshFromLocal(start, end);
      return;
    }

    try {
      const tbs = await api.timeBlocks({ from: start.toISOString(), to: end.toISOString(), limit: 2000 });
      const rows = (tbs.time_blocks ?? []).slice().sort((a: any, b: any) => (a.startAt ?? '').localeCompare(b.startAt ?? ''));
      setTimeBlocks(rows);
      const due = await api.tasks({ due_from: start.toISOString(), due_to: end.toISOString(), limit: 4000 });
      const dueRows = (due.tasks ?? []).filter((t: any) => t.status !== 'done' && t.status !== 'draft' && t.status !== 'canceled' && !t.deletedAt);
      setTodayTasks(sortTodayTasks(dueRows));

      if (props.lfEnabled) {
        await localfirst.open();
        for (const b of rows ?? []) {
          if (b?.id) await localfirst.entityPut('time_block', b.id, b);
        }
        for (const t of due.tasks ?? []) {
          if (t?.id) await localfirst.entityPut('task', t.id, t);
        }
      }
    } catch {
      if (props.lfEnabled) {
        await refreshFromLocal(start, end);
        return;
      }
      throw new Error('refresh failed');
    }
  }

  useEffect(() => {
    refresh().catch(() => {});
  }, []);

  useEffect(() => {
    if (!props.event) return;
    if (props.event.type.startsWith('task.') || props.event.type.startsWith('changeset.') || props.event.type.startsWith('timeblock.')) {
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

    const { changeset } = await api.propose({
      idempotency_key: idem,
      operations
    });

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

  function localDateKey(d: Date) {
    const pad2 = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  async function previewPlanToday() {
    if (!todayTasks.length) {
      props.toast({ kind: 'warn', message: '今天没有到期任务可规划' });
      return;
    }
    const tzid = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const date = localDateKey(new Date());
    const req = {
      date,
      tzid,
      work_start: wh.safeWorkStart,
      work_end: wh.safeWorkEnd,
      max_tasks: Math.min(Math.max(todayTasks.length, 1), 100),
      skip_already_timeblocked: true,
      include_overdue: false,
      include_today: true
    };
    setPreview({
      kind: 'plan_today',
      title: '规划今天（Agent）',
      taskList: todayTasks.map((t: any) => ({
        id: t.id,
        title: t.title,
        priority: Number.isFinite(t.priority) ? Number(t.priority) : 0,
        dueAt: t.dueAt ?? null
      })),
      request: req
    });
  }

  async function confirmPreview() {
    if (!preview) return;

    const req = preview.request ?? {};
    const idem = `ui_plan_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    const out = await api.planTodayPropose({ idempotency_key: idem, dry_run: false, ...req });
    setPreview(null);

    const changeset = out.changeset;
    if (changeset.policyDecision === 'ALLOW') {
      await api.apply(changeset.id);
      props.toast({ kind: 'ok', message: '今日规划已创建并应用' });
      await refresh();
      return;
    }
    if (changeset.policyDecision === 'REQUIRE_APPROVAL') {
      props.toast({ kind: 'warn', message: '规划已创建，需审批后生效' });
      nav('/approvals');
      return;
    }
    props.toast({ kind: 'error', message: '规划被策略拒绝' });
  }

  const scrollToPeriod = (period: 'morning' | 'afternoon' | 'evening') => {
    const timelineEl = document.querySelector('.dayTimelineContainer') as HTMLElement;
    if (!timelineEl) return;
    const hourHeight = 64;
    let hour = 0;
    if (period === 'morning') hour = 8;
    else if (period === 'afternoon') hour = 13;
    else hour = 18;
    timelineEl.scrollTo({ top: hour * hourHeight, behavior: 'smooth' });
  };

  return (
    <div className="page todayPage">
      <div className="pageHeader todayHeader">
        <div>
          <div className="h1">今天</div>
          <div className="muted">截止日期为今天的任务（按优先级）</div>
        </div>
        <div className="actions todayActions">
          <div className="periodButtons">
            <button onClick={() => scrollToPeriod('morning')}>上午</button>
            <button onClick={() => scrollToPeriod('afternoon')}>下午</button>
            <button onClick={() => scrollToPeriod('evening')}>晚上</button>
          </div>
          <button
            className="planBtn"
            onClick={() =>
              previewPlanToday().catch((e) => props.toast({ kind: 'error', message: e?.error?.message ?? 'Error' }))
            }
          >
            规划今天
          </button>
          <button onClick={() => refresh().catch(() => {})}>刷新</button>
        </div>
      </div>

      <div className="todayTimeBlock">
        <div className="blockHeader">
          <div className="h2">时间块</div>
          <div className="actions">
            <span className="muted small">Work</span>
            <input
              type="time"
              value={wh.workStart}
              onChange={(e) => wh.setWorkStart(e.target.value)}
              title="工作开始时间"
              style={{ width: 112 }}
            />
            <span className="muted small">-</span>
            <input
              type="time"
              value={wh.workEnd}
              onChange={(e) => wh.setWorkEnd(e.target.value)}
              title="工作结束时间"
              style={{ width: 112 }}
            />
            <button
              onClick={() => {
                const now = new Date();
                const start = new Date(now);
                start.setSeconds(0, 0);
                start.setMinutes(Math.floor(start.getMinutes() / 15) * 15);
                const end = new Date(start.getTime() + 60 * 60 * 1000);
                proposeAndMaybeApply([
                  { type: 'timeblock.create', timeblock: { title: 'Focus', startAt: start.toISOString(), endAt: end.toISOString() } }
                ]).catch((e) => props.toast({ kind: 'error', message: e?.error?.message ?? 'Error' }));
              }}
            >
              + 1h Block
            </button>
          </div>
        </div>
        <div className="dayTimelineContainer">
          <DayTimeline
            dayStart={new Date(new Date().setHours(0, 0, 0, 0))}
            dayEnd={new Date(new Date().setHours(23, 59, 59, 999))}
            blocks={timeBlocks}
            workWindow={{ startMin: wh.startMin, endMin: wh.endMin, label: 'Work' }}
            onSelect={props.onSelect}
            onMove={(b, nextStartAtIso, nextEndAtIso) => {
              proposeAndMaybeApply([
                { type: 'timeblock.move', timeblockId: b.id, startAt: nextStartAtIso, endAt: nextEndAtIso, expectedVersion: b.version }
              ]).catch((e) => props.toast({ kind: 'error', message: e?.error?.message ?? 'Error' }));
            }}
            onDelete={(b) => {
              proposeAndMaybeApply([{ type: 'timeblock.delete', timeblockId: b.id, expectedVersion: b.version }]).catch((e) =>
                props.toast({ kind: 'error', message: e?.error?.message ?? 'Error' })
              );
            }}
          />
        </div>
      </div>

      {preview ? (
        <Modal
          title={preview.title}
          onClose={() => setPreview(null)}
          actions={
            <div className="actions">
              <button onClick={() => setPreview(null)}>取消</button>
              <button onClick={() => confirmPreview().catch((e) => props.toast({ kind: 'error', message: e?.error?.message ?? 'Error' }))}>
                创建规划
              </button>
            </div>
          }
        >
          <div className="muted small" style={{ marginBottom: '12px' }}>
            将对以下任务进行今日时间块规划（仅截止日期为今天，按优先级从高到低）：
          </div>
          <div className="table">
            {preview.taskList.map((t, idx) => (
              <div key={t.id} className="row upcomingRow">
                <div className="title">{idx + 1}. {t.title}</div>
                <div className="meta">{t.dueAt ? new Date(t.dueAt).toLocaleString() : '-'}</div>
                <div className="meta">P{t.priority}</div>
                <div />
              </div>
            ))}
          </div>
        </Modal>
      ) : null}
    </div>
  );
}
