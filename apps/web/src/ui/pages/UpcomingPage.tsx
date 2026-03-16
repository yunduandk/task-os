import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { Toast } from '../../hooks/useToasts';
import { api } from '../../api/client';
import { localfirst } from '../../localfirst/localfirst';
import { Modal } from '../../components/Modal';
import { useWorkHours } from './CalendarPage';

export function UpcomingPage(props: {
  onSelect: (x: any) => void;
  toast: (t: { kind: Toast['kind']; message: string }) => void;
  event: { id: number; type: string; data: any } | null;
  mode?: 'upcoming' | 'next7';
  lfEnabled: boolean;
}) {
  const nav = useNavigate();
  const wh = useWorkHours();
  const [groupMode, setGroupMode] = useState<'day' | 'week'>('day');
  const [byGroup, setByGroup] = useState<Record<string, any[]>>({});
  const [preview, setPreview] = useState<{
    kind: 'plan_week';
    title: string;
    changeset: any;
    plan?: any;
    request?: any;
  } | null>(null);

  function pad2(n: number) {
    return String(n).padStart(2, '0');
  }

  function localDayKey(iso: string) {
    const d = new Date(iso);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  function localWeekKey(iso: string) {
    const d = new Date(iso);
    const day = d.getDay(); // 0..6, Sunday=0
    const sinceMon = (day + 6) % 7;
    const mon = new Date(d);
    mon.setDate(d.getDate() - sinceMon);
    mon.setHours(0, 0, 0, 0);
    return `${mon.getFullYear()}-${pad2(mon.getMonth() + 1)}-${pad2(mon.getDate())}`;
  }

  function labelForDayKey(key: string) {
    if (key === 'NO_DUE') return '无截止日期';
    // Parse as local time.
    const d = new Date(`${key}T00:00:00`);
    return Number.isNaN(d.getTime()) ? key : d.toLocaleDateString();
  }

  function labelForGroupKey(key: string) {
    if (key === 'NO_DUE') return '无截止日期';
    if (groupMode === 'week') {
      const start = new Date(`${key}T00:00:00`);
      const end = new Date(start.getTime() + 6 * 24 * 3600 * 1000);
      return `从 ${start.toLocaleDateString()} 到 ${end.toLocaleDateString()}（周）`;
    }
    return labelForDayKey(key);
  }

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

  async function refresh() {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const from =
      props.mode === 'next7'
        ? new Date(start.getTime()) // today
        : new Date(start.getTime() + 24 * 3600 * 1000); // tomorrow
    const to = new Date(from.getTime() + 7 * 24 * 3600 * 1000 - 1); // next 7 days end

    async function refreshFromLocal() {
      await localfirst.open();
      const all = await localfirst.entitiesByType('task');
      const fromMs = from.getTime();
      const toMs = to.getTime();
      const rows = (all ?? []).filter((t: any) => {
        if (!t?.dueAt) return false;
        if (t.deletedAt) return false;
        if (t.status === 'done' || t.status === 'draft') return false;
        const ms = new Date(t.dueAt).getTime();
        return Number.isFinite(ms) && ms >= fromMs && ms <= toMs;
      });

      const grouped: Record<string, any[]> = {};
      for (const t of rows) {
        const k = t.dueAt
          ? groupMode === 'week'
            ? localWeekKey(t.dueAt)
            : localDayKey(t.dueAt)
          : 'NO_DUE';
        grouped[k] = grouped[k] ?? [];
        grouped[k].push(t);
      }
      setByGroup(grouped);
    }

    if (props.lfEnabled && !navigator.onLine) {
      await refreshFromLocal();
      return;
    }

    let rows: any[] = [];
    try {
      const r = await api.tasks({ due_from: from.toISOString(), due_to: to.toISOString(), limit: 4000 });
      const inst = await api.taskInstances({ from: from.toISOString(), to: to.toISOString(), limit: 1000 });

      rows = [
        ...(r.tasks ?? []).filter((t) => t.status !== 'done' && t.status !== 'draft'),
        ...(inst.instances ?? []).filter((t) => t.status !== 'done')
      ];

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
      throw new Error('upcoming refresh failed');
    }

    const grouped: Record<string, any[]> = {};
    for (const t of rows) {
      const k = t.dueAt
        ? groupMode === 'week'
          ? localWeekKey(t.dueAt)
          : localDayKey(t.dueAt)
        : 'NO_DUE';
      grouped[k] = grouped[k] ?? [];
      grouped[k].push(t);
    }
    setByGroup(grouped);
  }

  async function previewPlanWeek() {
    const tzid = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const week_start = localWeekKey(new Date().toISOString());
    const req = {
      week_start,
      tzid,
      days: 5,
      work_start: wh.safeWorkStart,
      work_end: wh.safeWorkEnd,
      max_tasks: 60,
      skip_already_timeblocked: true,
      include_overdue: true,
      include_within_range: true,
      start_from_today: true,
      clamp_start_to_now: true
    };

    const idem = `ui_plan_week_dry_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    const out = await api.planWeekPropose({ idempotency_key: idem, dry_run: true, ...req });
    setPreview({
      kind: 'plan_week',
      title: `规划本周（Agent，${week_start} 起）`,
      changeset: out.changeset,
      plan: out.plan,
      request: req
    });
  }

  async function confirmPreview() {
    if (!preview) return;
    const req = preview.request ?? {};
    const idem = `ui_plan_week_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    const out = await api.planWeekPropose({ idempotency_key: idem, dry_run: false, ...req });
    setPreview(null);

    const changeset = out.changeset;
    if (changeset.policyDecision === 'ALLOW') {
      await api.apply(changeset.id);
      props.toast({ kind: 'ok', message: 'Planned + applied' });
      await refresh();
      return;
    }
    if (changeset.policyDecision === 'REQUIRE_APPROVAL') {
      props.toast({ kind: 'warn', message: 'Plan created (requires approval)' });
      nav('/approvals');
      await refresh();
      return;
    }
    props.toast({ kind: 'error', message: 'Plan denied by policy' });
    await refresh();
  }

  useEffect(() => {
    refresh().catch(() => {});
  }, [groupMode, props.mode]);

  useEffect(() => {
    if (!props.event) return;
    if (props.event.type.startsWith('task.') || props.event.type.startsWith('changeset.')) {
      refresh().catch(() => {});
    }
  }, [props.event?.id]);

  const keys = Object.keys(byGroup).sort((a, b) => {
    if (a === 'NO_DUE') return 1;
    if (b === 'NO_DUE') return -1;
    return a.localeCompare(b);
  });

  return (
    <div className="page">
      <div className="pageHeader">
        <div>
          <div className="h1">{props.mode === 'next7' ? '最近 7 天' : '未来'}</div>
          <div className="muted">
            基于截止日期的未来视图。按{groupMode === 'day' ? '天' : '周'}分组；把任务拖到其他分组可改期（按周拖拽会改到周一）。
          </div>
        </div>
        <div className="actions">
          <button onClick={() => setGroupMode('day')}>按天</button>
          <button onClick={() => setGroupMode('week')}>按周</button>
          <button
            onClick={() =>
              previewPlanWeek().catch((e) => props.toast({ kind: 'error', message: e?.error?.message ?? 'Error' }))
            }
          >
            规划本周
          </button>
          <button onClick={() => refresh().catch(() => {})}>刷新</button>
        </div>
      </div>

      {keys.length === 0 ? (
        <div className="empty">暂无未来任务</div>
      ) : (
        keys.map((k) => (
          <div
            className="block"
            key={k}
            onDragOver={(e) => {
              if (k === 'NO_DUE') return;
              e.preventDefault();
            }}
            onDrop={(e) => {
              if (k === 'NO_DUE') return;
              e.preventDefault();
              const raw = e.dataTransfer.getData('application/json');
              if (!raw) return;
              try {
                const data = JSON.parse(raw);
                if (data.kind !== 'task') {
                  props.toast({ kind: 'warn', message: 'MVP：这里只支持普通任务改期（不支持重复实例）' });
                  return;
                }
                const local = new Date(`${k}T18:00:00`);
                proposeAndMaybeApply([
                  {
                    type: 'task.update',
                    taskId: data.taskId,
                    expectedVersion: data.version,
                    patch: { dueAt: local.toISOString() }
                  }
                ]).catch((err) => props.toast({ kind: 'error', message: err?.error?.message ?? 'Error' }));
              } catch {
                // ignore
              }
            }}
          >
            <div className="h2">{labelForGroupKey(k)}</div>
            <div className="table">
              {byGroup[k].map((t) => (
                <div
                  key={t.id}
                  className="row upcomingRow"
                  draggable={!t.taskId}
                  onDragStart={(e) => {
                    if (t.taskId) return;
                    e.dataTransfer.setData('application/json', JSON.stringify({ kind: 'task', taskId: t.id, version: t.version }));
                    e.dataTransfer.effectAllowed = 'move';
                  }}
                  onClick={() => props.onSelect(t)}
                >
                  <div className="title">{t.title}</div>
                  <div className="meta">{t.taskId ? 'inst' : `v${t.version}`}</div>
                  <div />
                  <div />
                </div>
              ))}
            </div>
          </div>
        ))
      )}

      {preview ? (
        <Modal
          title={preview.title}
          onClose={() => setPreview(null)}
          actions={
            <div className="actions">
              <button onClick={() => setPreview(null)}>取消</button>
              <button
                onClick={() =>
                  confirmPreview().catch((e) => props.toast({ kind: 'error', message: e?.error?.message ?? 'Error' }))
                }
              >
                Create Plan
              </button>
            </div>
          }
        >
          <div className="muted small">
            Plan: scheduled={Array.isArray(preview.plan?.scheduled) ? preview.plan.scheduled.length : 0} skipped=
            {Array.isArray(preview.plan?.skipped) ? preview.plan.skipped.length : 0}
          </div>
          <div className="muted small">
            Policy: {preview.changeset.policyDecision} risk={preview.changeset.riskScore} reason={preview.changeset.policyReason}
          </div>
          <pre className="code">{JSON.stringify(preview.plan, null, 2)}</pre>
          <pre className="code">{JSON.stringify(preview.changeset.computedDiff, null, 2)}</pre>
        </Modal>
      ) : null}
    </div>
  );
}
