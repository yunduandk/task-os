import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../../api/client';
import { localfirst } from '../../localfirst/localfirst';
import type { Toast } from '../../hooks/useToasts';
import { isStandaloneFocusBlock, taskDisplayTitle, timeBlockDisplayTitle } from '../taskBrief';

export function DayTimeline(props: {
  dayStart: Date;
  dayEnd: Date;
  blocks: any[];
  workWindow?: { startMin: number; endMin: number; label?: string };
  onSelect: (b: any) => void;
  onMove: (b: any, nextStartAtIso: string, nextEndAtIso: string) => void;
  onDelete: (b: any) => void;
  onCreate?: (startAtIso: string, endAtIso: string) => void;
  onDropItem?: (raw: any, targetStartAtIso: string) => void;
  getDragPayload?: (b: any) => any;
}) {
  const PX_PER_MIN = 1.2;
  const MINUTES_PER_DAY = 24 * 60;
  const SNAP_MIN = 5;
  const MAGNET_MIN = 7;

  const [drag, setDrag] = useState<null | {
    pointerId: number;
    mode: 'move' | 'resize';
    block: any;
    startY: number;
    origStartMs: number;
    origEndMs: number;
  }>(null);

  const [preview, setPreview] = useState<null | { id: string; startMs: number; endMs: number }>(null);
  const [dropLine, setDropLine] = useState<null | { min: number }>(null);

  const dayStartMs = props.dayStart.getTime();

  const toMin = (ms: number) => (ms - dayStartMs) / 60000;
  const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
  const snap = (mins: number) => Math.round(mins / SNAP_MIN) * SNAP_MIN;

  const workWin = useMemo(() => {
    const s = props.workWindow?.startMin;
    const e = props.workWindow?.endMin;
    if (typeof s !== 'number' || typeof e !== 'number') return null;
    if (!Number.isFinite(s) || !Number.isFinite(e)) return null;
    if (e <= s) return null;
    return { startMin: clamp(s, 0, MINUTES_PER_DAY), endMin: clamp(e, 0, MINUTES_PER_DAY) };
  }, [props.workWindow?.startMin, props.workWindow?.endMin]);

  const guideMins = useMemo(() => {
    const guides: number[] = [0, MINUTES_PER_DAY];
    if (workWin) guides.push(workWin.startMin, workWin.endMin);
    for (const b of props.blocks ?? []) {
      if (drag?.block?.id && b?.id === drag.block.id) continue;
      const s = new Date(b.startAt).getTime();
      const e = new Date(b.endAt).getTime();
      if (!Number.isFinite(s) || !Number.isFinite(e)) continue;
      guides.push(clamp(snap(toMin(s)), 0, MINUTES_PER_DAY));
      guides.push(clamp(snap(toMin(e)), 0, MINUTES_PER_DAY));
    }
    return Array.from(new Set(guides)).sort((a, b) => a - b);
  }, [props.blocks, drag?.block?.id, workWin?.startMin, workWin?.endMin, dayStartMs]);

  const magnet = (mins: number) => {
    let best = mins;
    let bestDist = MAGNET_MIN + 0.0001;
    for (const g of guideMins) {
      const d = Math.abs(g - mins);
      if (d <= MAGNET_MIN && d < bestDist) {
        bestDist = d;
        best = g;
      }
    }
    return best;
  };

  const heightPx = MINUTES_PER_DAY * PX_PER_MIN;

  function minutesFromDragEvent(e: React.DragEvent) {
    const rect = (e.currentTarget as HTMLDivElement).getBoundingClientRect();
    const y = e.clientY - rect.top;
    return clamp(magnet(snap(y / PX_PER_MIN)), 0, MINUTES_PER_DAY - 1);
  }

  const onDoubleClick = (e: React.MouseEvent) => {
    if (!props.onCreate) return;
    if (e.target !== e.currentTarget) return;
    const rect = (e.currentTarget as HTMLDivElement).getBoundingClientRect();
    const y = e.clientY - rect.top;
    let mins = clamp(magnet(snap(y / PX_PER_MIN)), 0, MINUTES_PER_DAY - 10);
    if (workWin) {
      // If you double-click outside work hours, create inside the closest valid window.
      const maxStart = Math.max(workWin.startMin, workWin.endMin - 60);
      mins = clamp(mins, workWin.startMin, maxStart);
    }
    const startMs = dayStartMs + mins * 60000;
    const endMs = startMs + 60 * 60000;
    props.onCreate(new Date(startMs).toISOString(), new Date(endMs).toISOString());
  };

  const displayFor = (b: any) => {
    const startMs = preview && preview.id === b.id ? preview.startMs : new Date(b.startAt).getTime();
    const endMs = preview && preview.id === b.id ? preview.endMs : new Date(b.endAt).getTime();
    const startMin = clamp(toMin(startMs), 0, MINUTES_PER_DAY);
    const endMin = clamp(toMin(endMs), 0, MINUTES_PER_DAY);
    const top = startMin * PX_PER_MIN;
    const h = Math.max(10, (endMin - startMin) * PX_PER_MIN);
    return { top, h };
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    const rawDeltaMin = (e.clientY - drag.startY) / PX_PER_MIN;

    if (drag.mode === 'move') {
      const durationMin = (drag.origEndMs - drag.origStartMs) / 60000;
      const origStartMin = toMin(drag.origStartMs);

      let startMin = snap(origStartMin + rawDeltaMin);
      const endMin = startMin + durationMin;

      // Magnet either start or end edge (whichever needs the smaller adjustment).
      let bestAdj = 0;
      let bestDist = MAGNET_MIN + 0.0001;
      for (const g of guideMins) {
        const adjStart = g - startMin;
        const distStart = Math.abs(adjStart);
        if (distStart <= MAGNET_MIN && distStart < bestDist) {
          bestDist = distStart;
          bestAdj = adjStart;
        }
        const adjEnd = g - endMin;
        const distEnd = Math.abs(adjEnd);
        if (distEnd <= MAGNET_MIN && distEnd < bestDist) {
          bestDist = distEnd;
          bestAdj = adjEnd;
        }
      }
      startMin = startMin + bestAdj;
      startMin = clamp(startMin, 0, MINUTES_PER_DAY - Math.max(SNAP_MIN, durationMin));

      const startMs = dayStartMs + startMin * 60000;
      const endMs = startMs + durationMin * 60000;
      setPreview({ id: drag.block.id, startMs, endMs });
      return;
    }

    const startMs = drag.origStartMs;
    const startMin = clamp(toMin(startMs), 0, MINUTES_PER_DAY);
    let endMin = snap(toMin(drag.origEndMs) + rawDeltaMin);
    endMin = magnet(endMin);
    endMin = clamp(endMin, startMin + SNAP_MIN, MINUTES_PER_DAY);
    const endMs = dayStartMs + endMin * 60000;
    setPreview({ id: drag.block.id, startMs, endMs });
  };

  const onPointerUp = (e: React.PointerEvent) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    const next = preview && preview.id === drag.block.id ? preview : null;
    setDrag(null);
    setPreview(null);

    if (!next) return;

    const nextStartIso = new Date(next.startMs).toISOString();
    const nextEndIso = new Date(next.endMs).toISOString();
    if (nextStartIso === drag.block.startAt && nextEndIso === drag.block.endAt) return;
    props.onMove(drag.block, nextStartIso, nextEndIso);
  };

  return (
    <div className="timeline">
      <div
        className="timelineGrid"
        style={{ height: heightPx }}
        onDoubleClick={onDoubleClick}
        onDragOver={(e) => {
          if (!props.onDropItem) return;
          e.preventDefault();
          e.stopPropagation();
          const min = minutesFromDragEvent(e);
          setDropLine({ min });
        }}
        onDragLeave={() => setDropLine(null)}
        onDrop={(e) => {
          if (!props.onDropItem) return;
          e.preventDefault();
          e.stopPropagation();
          setDropLine(null);
          const raw = e.dataTransfer.getData('application/x-taskos');
          if (!raw) return;
          try {
            const data = JSON.parse(raw);
            const min = minutesFromDragEvent(e);
            const startMs = dayStartMs + min * 60000;
            props.onDropItem(data, new Date(startMs).toISOString());
          } catch {
            // ignore
          }
        }}
      >
        {workWin ? (
          <>
            {workWin.startMin > 0 ? (
              <div className="timelineUnavailable" style={{ top: 0, height: workWin.startMin * PX_PER_MIN }} />
            ) : null}
            <div
              className="timelineWorkWindow"
              style={{
                top: workWin.startMin * PX_PER_MIN,
                height: Math.max(1, (workWin.endMin - workWin.startMin) * PX_PER_MIN)
              }}
            >
              <div className="timelineWorkLabel">
                {props.workWindow?.label ?? 'Work'} {String(Math.floor(workWin.startMin / 60)).padStart(2, '0')}:
                {String(workWin.startMin % 60).padStart(2, '0')}-
                {String(Math.floor(workWin.endMin / 60)).padStart(2, '0')}:{String(workWin.endMin % 60).padStart(2, '0')}
              </div>
            </div>
            {workWin.endMin < MINUTES_PER_DAY ? (
              <div
                className="timelineUnavailable"
                style={{ top: workWin.endMin * PX_PER_MIN, height: (MINUTES_PER_DAY - workWin.endMin) * PX_PER_MIN }}
              />
            ) : null}
          </>
        ) : null}

        {Array.from({ length: 24 }).map((_, h) => (
          <div key={h} className="timelineHour" style={{ top: h * 60 * PX_PER_MIN }}>
            <div className="timelineHourLabel">{String(h).padStart(2, '0')}:00</div>
          </div>
        ))}

        {dropLine ? <div className="timelineDropLine" style={{ top: dropLine.min * PX_PER_MIN }} /> : null}

        {props.blocks.map((b) => {
          const { top, h } = displayFor(b);
          return (
            <div
              key={b.id}
              className={`timelineBlock ${drag?.block?.id === b.id ? 'dragging' : ''}`}
              style={{ top, height: h }}
              onClick={() => props.onSelect(b)}
              onPointerDown={(e) => {
                (e.currentTarget as any).setPointerCapture?.(e.pointerId);
                setDrag({
                  pointerId: e.pointerId,
                  mode: 'move',
                  block: b,
                  startY: e.clientY,
                  origStartMs: new Date(b.startAt).getTime(),
                  origEndMs: new Date(b.endAt).getTime()
                });
                setPreview({ id: b.id, startMs: new Date(b.startAt).getTime(), endMs: new Date(b.endAt).getTime() });
              }}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerUp}
            >
              <div className="timelineBlockTitle">{timeBlockDisplayTitle(b)}</div>
              <div className="timelineBlockMeta">
                {new Date(b.startAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}-
                {new Date(b.endAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
              </div>
              {props.getDragPayload ? (
                <div
                  className="timelineDragHandle"
                  draggable
                  onDragStart={(e) => {
                    try {
                      e.dataTransfer.setData('application/x-taskos', JSON.stringify(props.getDragPayload!(b)));
                      e.dataTransfer.effectAllowed = 'move';
                    } catch {
                      // ignore
                    }
                  }}
                  title="拖拽到其他日期/时间"
                >
                  拖
                </div>
              ) : null}
              <div
                className="timelineResize"
                onPointerDown={(e) => {
                  e.stopPropagation();
                  (e.currentTarget as any).setPointerCapture?.(e.pointerId);
                  setDrag({
                    pointerId: e.pointerId,
                    mode: 'resize',
                    block: b,
                    startY: e.clientY,
                    origStartMs: new Date(b.startAt).getTime(),
                    origEndMs: new Date(b.endAt).getTime()
                  });
                  setPreview({ id: b.id, startMs: new Date(b.startAt).getTime(), endMs: new Date(b.endAt).getTime() });
                }}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerCancel={onPointerUp}
              />
              <button
                className="timelineDelete danger"
                onClick={(e) => {
                  e.stopPropagation();
                  props.onDelete(b);
                }}
              >
                删
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function parseHHMMToMin(s: string) {
  const v = String(s ?? '').trim();
  const m = v.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (!Number.isFinite(hh) || !Number.isFinite(mm)) return null;
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  return hh * 60 + mm;
}

function minToHHMM(min: number) {
  const x = Math.max(0, Math.min(24 * 60 - 1, Math.floor(min)));
  const h = Math.floor(x / 60);
  const m = x % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function useWorkHours() {
  const [workStart, setWorkStart] = useState<string>(() => localStorage.getItem('taskos_work_start') ?? '09:00');
  const [workEnd, setWorkEnd] = useState<string>(() => localStorage.getItem('taskos_work_end') ?? '17:00');

  useEffect(() => {
    try {
      localStorage.setItem('taskos_work_start', workStart);
    } catch {
      // ignore
    }
  }, [workStart]);

  useEffect(() => {
    try {
      localStorage.setItem('taskos_work_end', workEnd);
    } catch {
      // ignore
    }
  }, [workEnd]);

  const rawStartMin = parseHHMMToMin(workStart) ?? 9 * 60;
  const rawEndMin = parseHHMMToMin(workEnd) ?? 17 * 60;

  const startMin = Math.max(0, Math.min(24 * 60 - 1, rawStartMin));
  const endMin = Math.max(startMin + 5, Math.min(24 * 60, rawEndMin));

  return {
    workStart,
    setWorkStart,
    workEnd,
    setWorkEnd,
    startMin,
    endMin,
    safeWorkStart: minToHHMM(startMin),
    safeWorkEnd: minToHHMM(endMin)
  };
}

export function CalendarPage(props: {
  listId: string | null;
  inboxListId: string | null;
  currentUserId: string | null;
  onSelect: (x: any) => void;
  toast: (t: { kind: Toast['kind']; message: string }) => void;
  event: { id: number; type: string; data: any } | null;
  lfEnabled: boolean;
}) {
  const nav = useNavigate();
  const wh = useWorkHours();
  const [viewMode, setViewMode] = useState<'month' | 'week' | 'day'>('month');
  const [focus, setFocus] = useState<Date>(() => {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d;
  });
  const [itemsByDay, setItemsByDay] = useState<Map<string, { tasks: any[]; instances: any[]; blocks: any[] }>>(
    () => new Map()
  );
  const [hoverDay, setHoverDay] = useState<string | null>(null);

  function pad2(n: number) {
    return String(n).padStart(2, '0');
  }

  function ymdLocal(d: Date) {
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  function readUserId(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  function isHiddenCalendarTask(taskLike: any): boolean {
    if (!taskLike) return true;
    if (taskLike.deletedAt) return true;
    const status = String(taskLike.status ?? '').toLowerCase();
    return status === 'draft' || status === 'done' || status === 'canceled' || status === 'skipped';
  }

  function isOwnedOrAssignedToMe(_taskLike: any): boolean {
    // Keep calendar consistent with list views: show workspace-visible tasks instead of
    // silently filtering to "mine" only.
    return true;
  }

  function monthLabel(d: Date) {
    return d.toLocaleDateString([], { year: 'numeric', month: 'long' });
  }

  function dayLabel(d: Date) {
    return d.toLocaleDateString([], { year: 'numeric', month: 'long', day: 'numeric' });
  }

  function startOfLocalDay(d: Date) {
    const x = new Date(d);
    x.setHours(0, 0, 0, 0);
    return x;
  }

  function startOfWeekMon(d: Date) {
    const x = startOfLocalDay(d);
    const sinceMon = (x.getDay() + 6) % 7;
    return new Date(x.getTime() - sinceMon * 24 * 3600 * 1000);
  }

  function visibleRange() {
    if (viewMode === 'day') {
      const from = startOfLocalDay(focus);
      const to = new Date(from.getTime() + 24 * 3600 * 1000);
      const days = [from];
      return { from, to, days };
    }
    if (viewMode === 'week') {
      const from = startOfWeekMon(focus);
      const to = new Date(from.getTime() + 7 * 24 * 3600 * 1000);
      const days = Array.from({ length: 7 }).map((_, i) => new Date(from.getTime() + i * 24 * 3600 * 1000));
      return { from, to, days };
    }

    const monthAnchor = new Date(focus);
    monthAnchor.setDate(1);
    monthAnchor.setHours(0, 0, 0, 0);
    const from = startOfMonthGrid(monthAnchor);
    const to = new Date(from.getTime() + 35 * 24 * 3600 * 1000);
    const days = Array.from({ length: 35 }).map((_, i) => new Date(from.getTime() + i * 24 * 3600 * 1000));
    return { from, to, days };
  }

  function startOfMonthGrid(d: Date) {
    const first = new Date(d);
    first.setDate(1);
    first.setHours(0, 0, 0, 0);
    // Monday-based grid.
    const mondayIdx = (first.getDay() + 6) % 7; // Mon=0 ... Sun=6
    const gridStart = new Date(first.getTime() - mondayIdx * 24 * 3600 * 1000);
    return gridStart;
  }

  async function proposeAndMaybeApply(operations: any[]) {
    const idem = `ui_${Date.now()}_${Math.random().toString(16).slice(2)}`;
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
      nav('/approvals');
      return;
    }
    props.toast({ kind: 'error', message: '被策略拒绝' });
  }

  async function refresh() {
    const vr = visibleRange();
    const rangeStart = vr.from;
    const rangeEnd = new Date(vr.to.getTime() - 1);

    async function refreshFromLocal() {
      await localfirst.open();
      const allTasks = await localfirst.entitiesByType('task');
      const allBlocks = await localfirst.entitiesByType('time_block');
      const taskMap = new Map((allTasks ?? []).filter((t: any) => t?.id).map((t: any) => [t.id, t]));

      const startMs = rangeStart.getTime();
      const endMs = rangeEnd.getTime();

      const map = new Map<string, { tasks: any[]; instances: any[]; blocks: any[] }>();

      for (const x of allTasks ?? []) {
        if (!x?.dueAt) continue;
        if (isHiddenCalendarTask(x)) continue;
        if (!isOwnedOrAssignedToMe(x)) continue;
        const ms = new Date(x.dueAt).getTime();
        if (!Number.isFinite(ms) || ms < startMs || ms > endMs) continue;
        const key = ymdLocal(new Date(x.dueAt));
        if (!map.has(key)) map.set(key, { tasks: [], instances: [], blocks: [] });
        map.get(key)!.tasks.push(x);
      }

      for (const rawBlock of allBlocks ?? []) {
        const b = (rawBlock?.taskId || rawBlock?.task_id)
          ? { ...rawBlock, task: taskMap.get(rawBlock.taskId ?? rawBlock.task_id) ?? null }
          : rawBlock;
        if (isStandaloneFocusBlock(b)) continue;
        if (b?.task && isHiddenCalendarTask(b.task)) continue;
        const start = new Date(b.startAt);
        const end = new Date(b.endAt);
        if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) continue;
        if (end.getTime() < startMs || start.getTime() > endMs) continue;

        const endExclusive = new Date(Math.max(start.getTime(), end.getTime() - 1));

        const cur = new Date(start);
        cur.setHours(0, 0, 0, 0);
        const last = new Date(endExclusive);
        last.setHours(0, 0, 0, 0);

        for (let d = new Date(cur); d.getTime() <= last.getTime(); d = new Date(d.getTime() + 24 * 3600 * 1000)) {
          const key = ymdLocal(d);
          if (!map.has(key)) map.set(key, { tasks: [], instances: [], blocks: [] });
          map.get(key)!.blocks.push(b);
        }
      }

      for (const [k, v] of map) {
        v.tasks.sort((a, b) => String(a.dueAt).localeCompare(String(b.dueAt)));
        v.instances.sort((a, b) => String(a.dueAt).localeCompare(String(b.dueAt)));
        v.blocks.sort((a, b) => String(a.startAt).localeCompare(String(b.startAt)));
        map.set(k, v);
      }

      setItemsByDay(map);
    }

    if (props.lfEnabled && !navigator.onLine) {
      await refreshFromLocal();
      return;
    }

    try {
      const t = await api.tasks({
        due_from: rangeStart.toISOString(),
        due_to: rangeEnd.toISOString(),
        include_deleted: false,
        limit: 2000
      });
      const taskMap = new Map((t.tasks ?? []).filter((x: any) => x?.id).map((x: any) => [x.id, x]));
      const inst = await api.taskInstances({
        from: rangeStart.toISOString(),
        to: rangeEnd.toISOString(),
        limit: 2000
      });
      const tb = await api.timeBlocks({ from: rangeStart.toISOString(), to: rangeEnd.toISOString(), limit: 2000 });

      const map = new Map<string, { tasks: any[]; instances: any[]; blocks: any[] }>();

      for (const x of t.tasks ?? []) {
        if (!x.dueAt) continue;
        if (isHiddenCalendarTask(x)) continue;
        if (!isOwnedOrAssignedToMe(x)) continue;
        const key = ymdLocal(new Date(x.dueAt));
        if (!map.has(key)) map.set(key, { tasks: [], instances: [], blocks: [] });
        map.get(key)!.tasks.push(x);
      }

      for (const x of inst.instances ?? []) {
        if (!x.dueAt) continue;
        if (isHiddenCalendarTask(x)) continue;
        if (!isOwnedOrAssignedToMe(x)) continue;
        const key = ymdLocal(new Date(x.dueAt));
        if (!map.has(key)) map.set(key, { tasks: [], instances: [], blocks: [] });
        map.get(key)!.instances.push(x);
      }

      for (const rawBlock of tb.time_blocks ?? []) {
        const b = (rawBlock?.taskId || rawBlock?.task_id)
          ? { ...rawBlock, task: taskMap.get(rawBlock.taskId ?? rawBlock.task_id) ?? null }
          : rawBlock;
        if (isStandaloneFocusBlock(b)) continue;
        if (b?.task && isHiddenCalendarTask(b.task)) continue;
        // Multi-day friendly: attach to each local day the block touches (end is treated as exclusive).
        const start = new Date(b.startAt);
        const end = new Date(b.endAt);
        if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) continue;
        const endExclusive = new Date(Math.max(start.getTime(), end.getTime() - 1));

        const cur = new Date(start);
        cur.setHours(0, 0, 0, 0);
        const last = new Date(endExclusive);
        last.setHours(0, 0, 0, 0);

        for (let d = new Date(cur); d.getTime() <= last.getTime(); d = new Date(d.getTime() + 24 * 3600 * 1000)) {
          const key = ymdLocal(d);
          if (!map.has(key)) map.set(key, { tasks: [], instances: [], blocks: [] });
          map.get(key)!.blocks.push(b);
        }
      }

      for (const [k, v] of map) {
        v.tasks.sort((a, b) => String(a.dueAt).localeCompare(String(b.dueAt)));
        v.instances.sort((a, b) => String(a.dueAt).localeCompare(String(b.dueAt)));
        v.blocks.sort((a, b) => String(a.startAt).localeCompare(String(b.startAt)));
        map.set(k, v);
      }

      setItemsByDay(map);

      if (props.lfEnabled) {
        await localfirst.open();
        for (const x of t.tasks ?? []) {
          if (x?.id) await localfirst.entityPut('task', x.id, x);
        }
        for (const b of tb.time_blocks ?? []) {
          if (b?.id) await localfirst.entityPut('time_block', b.id, b);
        }
      }
    } catch {
      if (props.lfEnabled) {
        await refreshFromLocal();
        return;
      }
      throw new Error('calendar refresh failed');
    }
  }

  useEffect(() => {
    refresh().catch(() => {});
  }, [viewMode, focus.getTime(), props.currentUserId]);

  useEffect(() => {
    if (!props.event) return;
    if (props.event.type.startsWith('task.') || props.event.type.startsWith('timeblock.') || props.event.type.startsWith('changeset.')) {
      refresh().catch(() => {});
    }
  }, [props.event?.id]);

  const vr = useMemo(() => visibleRange(), [viewMode, focus.getTime()]);
  const days = useMemo(() => vr.days, [vr.from.getTime(), viewMode, focus.getTime()]);

  function dragPayload(kind: 'task' | 'instance' | 'timeblock', x: any) {
    if (kind === 'task') {
      return {
        kind,
        id: x.id,
        title: x.title,
        dueAt: x.dueAt,
        estimatedMinutes: x.estimatedMinutes,
        version: x.version
      };
    }
    if (kind === 'instance') {
      return { kind, taskId: x.taskId, occurrenceAt: x.dueAt, title: x.title };
    }
    return { kind, id: x.id, startAt: x.startAt, endAt: x.endAt, version: x.version };
  }

  function rangeLabel() {
    if (viewMode === 'month') {
      const d = new Date(focus);
      d.setDate(1);
      return monthLabel(d);
    }
    if (viewMode === 'day') {
      return dayLabel(focus);
    }
    const from = startOfWeekMon(focus);
    const to = new Date(from.getTime() + 6 * 24 * 3600 * 1000);
    return `${from.toLocaleDateString()} - ${to.toLocaleDateString()}`;
  }

  function onDropToDay(day: Date, raw: any) {
    const targetDay = new Date(day);
    targetDay.setHours(0, 0, 0, 0);

    if (raw.kind === 'instance') {
      props.toast({ kind: 'warn', message: 'MVP：不能拖拽单个重复实例。请在右侧检查器里使用“改后续”。' });
      return;
    }

    if (raw.kind === 'task') {
      const old = new Date(raw.dueAt);
      let hh = old.getHours();
      let mm = old.getMinutes();
      // If it looks like a date-only midnight due, default to 18:00.
      if (hh === 0 && mm === 0) {
        hh = 18;
        mm = 0;
      }
      const next = new Date(targetDay);
      next.setHours(hh, mm, 0, 0);

      proposeAndMaybeApply([
        { type: 'task.update', taskId: raw.id, expectedVersion: raw.version, patch: { dueAt: next.toISOString() } }
      ]).catch((e) => props.toast({ kind: 'error', message: e?.error?.message ?? 'Error' }));
      return;
    }

    if (raw.kind === 'timeblock') {
      const start = new Date(raw.startAt);
      const end = new Date(raw.endAt);
      const startDay = new Date(start);
      startDay.setHours(0, 0, 0, 0);

      const deltaMs = targetDay.getTime() - startDay.getTime();
      const nextStart = new Date(start.getTime() + deltaMs);
      const nextEnd = new Date(end.getTime() + deltaMs);

      proposeAndMaybeApply([
        { type: 'timeblock.move', timeblockId: raw.id, startAt: nextStart.toISOString(), endAt: nextEnd.toISOString(), expectedVersion: raw.version }
      ]).catch((e) => props.toast({ kind: 'error', message: e?.error?.message ?? 'Error' }));
      return;
    }
  }

  return (
    <div className="page">
      <div className="pageHeader">
        <div>
          <div className="h1">日历</div>
          <div className="muted">{rangeLabel()}</div>
        </div>
        <div className="actions">
          <button
            className={viewMode === 'month' ? 'active' : ''}
            onClick={() => {
              setViewMode('month');
              const d = new Date(focus);
              d.setDate(1);
              d.setHours(0, 0, 0, 0);
              setFocus(d);
            }}
          >
            月
          </button>
          <button className={viewMode === 'week' ? 'active' : ''} onClick={() => setViewMode('week')}>
            周
          </button>
          <button className={viewMode === 'day' ? 'active' : ''} onClick={() => setViewMode('day')}>
            日
          </button>
          <button
            onClick={() => {
              const d = new Date(focus);
              if (viewMode === 'month') {
                d.setMonth(d.getMonth() - 1);
                d.setDate(1);
              } else if (viewMode === 'week') {
                d.setDate(d.getDate() - 7);
              } else {
                d.setDate(d.getDate() - 1);
              }
              d.setHours(0, 0, 0, 0);
              setFocus(d);
            }}
          >
            上一个
          </button>
          <button
            onClick={() => {
              const d = new Date();
              d.setHours(0, 0, 0, 0);
              if (viewMode === 'month') d.setDate(1);
              setFocus(d);
            }}
          >
            今天
          </button>
          <button
            onClick={() => {
              const d = new Date(focus);
              if (viewMode === 'month') {
                d.setMonth(d.getMonth() + 1);
                d.setDate(1);
              } else if (viewMode === 'week') {
                d.setDate(d.getDate() + 7);
              } else {
                d.setDate(d.getDate() + 1);
              }
              d.setHours(0, 0, 0, 0);
              setFocus(d);
            }}
          >
            下一个
          </button>
          <button onClick={() => refresh().catch(() => {})}>刷新</button>
        </div>
      </div>

      {viewMode === 'month' ? (
        <div className="calendar">
          <div className="calDow">
            {['一', '二', '三', '四', '五', '六', '日'].map((x) => (
              <div key={x} className="calDowCell">
                {x}
              </div>
            ))}
          </div>

          <div className="calGrid">
          {days.map((d) => {
            const key = ymdLocal(d);
            const bucket = itemsByDay.get(key) ?? { tasks: [], instances: [], blocks: [] };
            const inMonth = d.getMonth() === new Date(focus.getFullYear(), focus.getMonth(), 1).getMonth();

            return (
              <div
                key={key}
                className={`calDay ${inMonth ? '' : 'dim'} ${hoverDay === key ? 'hover' : ''}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  setHoverDay(key);
                }}
                onDragLeave={() => setHoverDay((x) => (x === key ? null : x))}
                onDrop={(e) => {
                  e.preventDefault();
                  setHoverDay(null);
                  const raw = e.dataTransfer.getData('application/x-taskos');
                  if (!raw) return;
                  try {
                    onDropToDay(d, JSON.parse(raw));
                  } catch {
                    // ignore
                  }
                }}
                onDoubleClick={() => {
                  // 检查日期是否已经过去
                  const today = new Date();
                  today.setHours(0, 0, 0, 0);
                  if (d < today) {
                    props.toast({ kind: 'warn', message: '不能为过去的日期创建任务' });
                    return;
                  }
                  const title = window.prompt(`在 ${key} 创建任务`, '');
                  if (!title) return;
                  const due = new Date(d);
                  due.setHours(18, 0, 0, 0);
                  const listId = props.listId ?? props.inboxListId ?? null;
                  proposeAndMaybeApply([
                    { type: 'task.create', task: { listId, title: title.trim() || '（未命名）', status: 'todo', dueAt: due.toISOString(), sourceType: 'human', sourceRef: 'ui.calendar_create' } }
                  ]).catch((e) => props.toast({ kind: 'error', message: e?.error?.message ?? 'Error' }));
                }}
              >
                <div className="calDayHeader">
                  <div className="calDayNum">{d.getDate()}</div>
                  <div className="calDayMeta muted">{key}</div>
                </div>

                <div className="calItems">
                  {bucket.blocks.slice(0, 4).map((b) => (
                    <div
                      key={b.id}
                      className="calItem tb"
                      draggable
                      onDragStart={(e) => {
                        e.dataTransfer.setData('application/x-taskos', JSON.stringify(dragPayload('timeblock', b)));
                        e.dataTransfer.effectAllowed = 'move';
                      }}
                      onClick={() => props.onSelect(b)}
                      title="拖拽到其他日期可移动"
                    >
                      <span className="calItemDot" />
                      <span className="calItemTitle">{timeBlockDisplayTitle(b)}</span>
                      <span className="calItemTime">
                        {new Date(b.startAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                      </span>
                    </div>
                  ))}

                  {bucket.tasks.slice(0, 6).map((t) => (
                    <div
                      key={t.id}
                      className="calItem task"
                      draggable
                      onDragStart={(e) => {
                        e.dataTransfer.setData('application/x-taskos', JSON.stringify(dragPayload('task', t)));
                        e.dataTransfer.effectAllowed = 'move';
                      }}
                      onClick={() => props.onSelect(t)}
                      title="拖拽可改期"
                    >
                      <span className="calItemDot" />
                      <span className="calItemTitle">{taskDisplayTitle(t)}</span>
                      <span className="calItemTime">
                        {t.dueAt ? new Date(t.dueAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''}
                      </span>
                    </div>
                  ))}

                  {bucket.instances.slice(0, 4).map((x, idx) => (
                    <div
                      key={`${x.taskId}:${x.dueAt}:${idx}`}
                      className="calItem instance"
                      draggable
                      onDragStart={(e) => {
                        e.dataTransfer.setData('application/x-taskos', JSON.stringify(dragPayload('instance', x)));
                        e.dataTransfer.effectAllowed = 'none';
                      }}
                      onClick={() => props.onSelect(x)}
                      title="重复实例（MVP 禁用拖拽）"
                    >
                      <span className="calItemDot" />
                      <span className="calItemTitle">{x.title}</span>
                      <span className="calItemTime">
                        {new Date(x.dueAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                      </span>
                    </div>
                  ))}

                  {bucket.tasks.length + bucket.blocks.length + bucket.instances.length > 14 ? (
                    <div className="calMore muted small">+ 更多...</div>
                  ) : null}
                </div>
              </div>
            );
          })}
          </div>
        </div>
      ) : viewMode === 'week' ? (
        <div className="calWeek">
          {days.map((d) => {
            const key = ymdLocal(d);
            const bucket = itemsByDay.get(key) ?? { tasks: [], instances: [], blocks: [] };
            const dayStart = new Date(d);
            dayStart.setHours(0, 0, 0, 0);
            const dayEnd = new Date(dayStart.getTime() + 24 * 3600 * 1000 - 1);
            const weekday = d.toLocaleDateString([], { weekday: 'short' });

            return (
              <div
                key={key}
                className="calWeekCol"
                onDragOver={(e) => {
                  e.preventDefault();
                  setHoverDay(key);
                }}
                onDragLeave={() => setHoverDay((x) => (x === key ? null : x))}
                onDrop={(e) => {
                  e.preventDefault();
                  setHoverDay(null);
                  const raw = e.dataTransfer.getData('application/x-taskos');
                  if (!raw) return;
                  try {
                    onDropToDay(d, JSON.parse(raw));
                  } catch {
                    // ignore
                  }
                }}
              >
                <div className={`calWeekColHeader ${hoverDay === key ? 'hover' : ''}`}>
                  <div className="calWeekColTitle">{weekday}</div>
                  <div className="calWeekColMeta muted small">{key}</div>
                </div>
                <div className="calWeekColTasks">
                  {(bucket.tasks ?? []).slice(0, 6).map((t) => (
                    <div key={t.id} className="calChip" draggable onDragStart={(e) => {
                      e.dataTransfer.setData('application/x-taskos', JSON.stringify(dragPayload('task', t)));
                      e.dataTransfer.effectAllowed = 'move';
                    }} onClick={() => props.onSelect(t)} title="拖拽到列头可改期；拖拽到时间轴可 timebox（创建时间块）">
                      {taskDisplayTitle(t)}
                    </div>
                  ))}
                  {(bucket.instances ?? []).slice(0, 4).map((x, idx) => (
                    <div key={`${x.taskId}:${x.dueAt}:${idx}`} className="calChip dim" onClick={() => props.onSelect(x)} title="重复实例（MVP 禁用拖拽）">
                      {x.title}
                    </div>
                  ))}
                </div>
                <DayTimeline
                  dayStart={dayStart}
                  dayEnd={dayEnd}
                  blocks={bucket.blocks ?? []}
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
                  onDropItem={(raw, targetStartAtIso) => {
                    if (raw.kind === 'instance') {
                      props.toast({ kind: 'warn', message: 'MVP：不能拖拽单个重复实例。请在右侧检查器里使用“改后续”。' });
                      return;
                    }
                    if (raw.kind === 'task') {
                      const mins = Math.max(15, Math.min(8 * 60, Number(raw.estimatedMinutes) || 60));
                      const start = new Date(targetStartAtIso);
                      const end = new Date(start.getTime() + mins * 60000);
                      proposeAndMaybeApply([
                        {
                          type: 'timeblock.create',
                          timeblock: {
                            taskId: raw.id,
                            title: raw.title || '',
                            startAt: start.toISOString(),
                            endAt: end.toISOString()
                          }
                        }
                      ]).catch((e) => props.toast({ kind: 'error', message: e?.error?.message ?? 'Error' }));
                      return;
                    }
                    if (raw.kind === 'timeblock') {
                      const dur = Math.max(5 * 60000, new Date(raw.endAt).getTime() - new Date(raw.startAt).getTime());
                      const nextStart = new Date(targetStartAtIso);
                      const nextEnd = new Date(nextStart.getTime() + dur);
                      proposeAndMaybeApply([
                        { type: 'timeblock.move', timeblockId: raw.id, startAt: nextStart.toISOString(), endAt: nextEnd.toISOString(), expectedVersion: raw.version }
                      ]).catch((e) => props.toast({ kind: 'error', message: e?.error?.message ?? 'Error' }));
                    }
                  }}
                  getDragPayload={(b) => ({ kind: 'timeblock', id: b.id, startAt: b.startAt, endAt: b.endAt, version: b.version })}
                  onCreate={(startAtIso, endAtIso) => {
                    const title = window.prompt('创建时间块（标题可选）', '专注') ?? '';
                    proposeAndMaybeApply([
                      { type: 'timeblock.create', timeblock: { title: title.trim() || '', startAt: startAtIso, endAt: endAtIso } }
                    ]).catch((e) => props.toast({ kind: 'error', message: e?.error?.message ?? 'Error' }));
                  }}
                />
              </div>
            );
          })}
        </div>
      ) : (
        <div className="calDay">
          {(() => {
            const d = startOfLocalDay(focus);
            const key = ymdLocal(d);
            const bucket = itemsByDay.get(key) ?? { tasks: [], instances: [], blocks: [] };
            const dayStart = new Date(d);
            const dayEnd = new Date(dayStart.getTime() + 24 * 3600 * 1000 - 1);
            return (
              <div className="calDayPane">
                <div className="calDayPaneHeader">
                  <div className="h2">{dayLabel(d)}</div>
                  <div className="muted small">双击时间轴可创建 1 小时时间块；拖拽任务/时间块可跨日移动。</div>
                </div>
                <div className="calDayPaneTasks">
                  <div className="h2">任务</div>
                  <div className="table">
                    {(bucket.tasks ?? []).map((t) => (
                      <div key={t.id} className="row upcomingRow" onClick={() => props.onSelect(t)} draggable onDragStart={(e) => {
                        e.dataTransfer.setData('application/x-taskos', JSON.stringify(dragPayload('task', t)));
                        e.dataTransfer.effectAllowed = 'move';
                      }}>
                        <div className="title">{taskDisplayTitle(t)}</div>
                        <div className="meta">{t.dueAt ? new Date(t.dueAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '-'}</div>
                        <div />
                        <div />
                      </div>
                    ))}
                    {(bucket.tasks ?? []).length === 0 ? <div className="empty">当天暂无任务</div> : null}
                  </div>
                </div>
                <div className="calDayPaneTimeline">
                  <div className="h2">时间块</div>
                <DayTimeline
                  dayStart={dayStart}
                  dayEnd={dayEnd}
                  blocks={bucket.blocks ?? []}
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
                  onDropItem={(raw, targetStartAtIso) => {
                    if (raw.kind === 'instance') {
                      props.toast({ kind: 'warn', message: 'MVP：不能拖拽单个重复实例。请在右侧检查器里使用“改后续”。' });
                      return;
                    }
                    if (raw.kind === 'task') {
                      const mins = Math.max(15, Math.min(8 * 60, Number(raw.estimatedMinutes) || 60));
                      const start = new Date(targetStartAtIso);
                      const end = new Date(start.getTime() + mins * 60000);
                      proposeAndMaybeApply([
                        {
                          type: 'timeblock.create',
                          timeblock: {
                            taskId: raw.id,
                            title: raw.title || '',
                            startAt: start.toISOString(),
                            endAt: end.toISOString()
                          }
                        }
                      ]).catch((e) => props.toast({ kind: 'error', message: e?.error?.message ?? 'Error' }));
                      return;
                    }
                    if (raw.kind === 'timeblock') {
                      const dur = Math.max(5 * 60000, new Date(raw.endAt).getTime() - new Date(raw.startAt).getTime());
                      const nextStart = new Date(targetStartAtIso);
                      const nextEnd = new Date(nextStart.getTime() + dur);
                      proposeAndMaybeApply([
                        { type: 'timeblock.move', timeblockId: raw.id, startAt: nextStart.toISOString(), endAt: nextEnd.toISOString(), expectedVersion: raw.version }
                      ]).catch((e) => props.toast({ kind: 'error', message: e?.error?.message ?? 'Error' }));
                    }
                  }}
                  getDragPayload={(b) => ({ kind: 'timeblock', id: b.id, startAt: b.startAt, endAt: b.endAt, version: b.version })}
                  onCreate={(startAtIso, endAtIso) => {
                    const title = window.prompt('创建时间块（标题可选）', '专注') ?? '';
                    proposeAndMaybeApply([
                      { type: 'timeblock.create', timeblock: { title: title.trim() || '', startAt: startAtIso, endAt: endAtIso } }
                    ]).catch((e) => props.toast({ kind: 'error', message: e?.error?.message ?? 'Error' }));
                  }}
                />
                </div>
              </div>
            );
          })()}
        </div>
      )}
    </div>
  );
}
