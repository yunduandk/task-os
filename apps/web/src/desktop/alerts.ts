import { api } from '../api/client';
import { getPlatform, isDesktop } from '../platform';

type ServerEvent = { id: number; type: string; data: any };

const deliveredNotificationIds = new Set<string>();
const alertedFocusSessionIds = new Set<string>();

let audioCtx: AudioContext | null = null;
let audioUnlockInstalled = false;

function getAudioContextCtor(): typeof AudioContext | null {
  if (typeof window === 'undefined') return null;
  return (window.AudioContext || (window as any).webkitAudioContext || null) as typeof AudioContext | null;
}

function ensureAudioContext(): AudioContext | null {
  if (audioCtx) return audioCtx;
  const Ctor = getAudioContextCtor();
  if (!Ctor) return null;
  audioCtx = new Ctor();
  return audioCtx;
}

async function resumeAudioContext() {
  const ctx = ensureAudioContext();
  if (!ctx) return null;
  if (ctx.state === 'suspended') {
    try {
      await ctx.resume();
    } catch {
      return ctx;
    }
  }
  return ctx;
}

function scheduleBeep(ctx: AudioContext, when: number, durationMs: number, frequency: number, volume = 0.08) {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(frequency, when);
  gain.gain.setValueAtTime(0.0001, when);
  gain.gain.exponentialRampToValueAtTime(volume, when + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.0001, when + durationMs / 1000);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(when);
  osc.stop(when + durationMs / 1000 + 0.02);
}

async function playAlertSound(kind: 'reminder' | 'pomodoro') {
  const ctx = await resumeAudioContext();
  if (!ctx || ctx.state !== 'running') return;

  const startAt = ctx.currentTime + 0.02;
  if (kind === 'pomodoro') {
    scheduleBeep(ctx, startAt, 180, 880, 0.09);
    scheduleBeep(ctx, startAt + 0.24, 180, 988, 0.09);
    scheduleBeep(ctx, startAt + 0.48, 260, 1318, 0.1);
    return;
  }

  scheduleBeep(ctx, startAt, 150, 784, 0.08);
  scheduleBeep(ctx, startAt + 0.22, 220, 1046, 0.09);
}

export function installDesktopAlertAudioUnlock() {
  if (!isDesktop() || typeof window === 'undefined' || audioUnlockInstalled) return;
  audioUnlockInstalled = true;

  const unlock = () => {
    resumeAudioContext().catch(() => {});
  };

  window.addEventListener('pointerdown', unlock, { passive: true });
  window.addEventListener('keydown', unlock);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') unlock();
  });
}

async function fireDesktopAlert(kind: 'reminder' | 'pomodoro', title: string, body: string) {
  const platform = await getPlatform();
  await Promise.allSettled([
    platform.notify(title, body),
    playAlertSound(kind)
  ]);
}

function readNotificationObject(ev: ServerEvent) {
  if (ev.type !== 'notification.created') return null;
  return ev.data?.notification ?? null;
}

function reminderAlertCopy(notification: any): { title: string; body: string } | null {
  if (!notification || notification.type !== 'reminder') return null;

  const payload = (notification.payload ?? {}) as Record<string, unknown>;
  const reminderKind = String(payload.kind ?? '');
  const title = reminderKind === 'relative_due' ? '任务即将超时' : '任务提醒';
  const body = typeof payload.task_id === 'string' && payload.task_id
    ? `任务提醒已触发。打开 Task OS 查看任务详情。`
    : '你有一条新的任务提醒。';

  return { title, body };
}

export async function handleDesktopServerEventAlert(ev: ServerEvent) {
  if (!isDesktop()) return;

  const notification = readNotificationObject(ev);
  if (!notification) return;

  const dedupeId = String(notification.id ?? notification.dedupeKey ?? '');
  if (!dedupeId || deliveredNotificationIds.has(dedupeId)) return;

  const copy = reminderAlertCopy(notification);
  if (!copy) return;

  deliveredNotificationIds.add(dedupeId);
  await fireDesktopAlert('reminder', copy.title, copy.body);
}

function getFocusSessionDueAtMs(session: any): number | null {
  const startedAt = new Date(session?.startedAt ?? '').getTime();
  const plannedSeconds = Number(session?.plannedSeconds ?? 0);
  if (!Number.isFinite(startedAt) || !Number.isFinite(plannedSeconds) || plannedSeconds <= 0) return null;
  return startedAt + plannedSeconds * 1000;
}

function getFocusSessionAlertCopy(session: any) {
  const label = String(session?.title ?? '').trim();
  return {
    title: '番茄钟已到点',
    body: label ? `${label} 已结束，请决定休息还是继续。` : '当前专注时段已结束，请决定休息还是继续。'
  };
}

export async function checkDesktopFocusSessionAlerts() {
  if (!isDesktop()) return;

  const result = await api.focusSessions({ status: 'running', limit: 20 });
  const sessions = Array.isArray(result?.focus_sessions) ? result.focus_sessions : [];
  const activeIds = new Set<string>();
  const now = Date.now();

  for (const session of sessions) {
    const sessionId = String(session?.id ?? '');
    if (!sessionId) continue;
    activeIds.add(sessionId);

    const dueAtMs = getFocusSessionDueAtMs(session);
    if (!dueAtMs || dueAtMs > now || alertedFocusSessionIds.has(sessionId)) continue;

    alertedFocusSessionIds.add(sessionId);
    const copy = getFocusSessionAlertCopy(session);
    await fireDesktopAlert('pomodoro', copy.title, copy.body);
  }

  for (const sessionId of Array.from(alertedFocusSessionIds)) {
    if (!activeIds.has(sessionId)) {
      alertedFocusSessionIds.delete(sessionId);
    }
  }
}
