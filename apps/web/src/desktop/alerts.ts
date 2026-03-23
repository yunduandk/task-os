import { api } from '../api/client';
import { getPlatform, isDesktop } from '../platform';
import { getSavedNotificationPrefs, type NotificationPrefs, type NotificationSoundPreset } from '../ui/notificationPrefs';

type ServerEvent = { id: number; type: string; data: any };

const deliveredNotificationIds = new Set<string>();
const alertedFocusSessionIds = new Set<string>();
const DELIVERED_NOTIFICATION_STORAGE_KEY = 'taskos_desktop_delivered_notification_ids';
const MAX_PERSISTED_DELIVERED_IDS = 1000;
let reminderTickInFlight: Promise<void> | null = null;
let lastReminderTickAt = 0;

let audioCtx: AudioContext | null = null;
let audioUnlockInstalled = false;

function loadDeliveredNotificationIds() {
  if (typeof window === 'undefined') return;
  try {
    const raw = window.localStorage.getItem(DELIVERED_NOTIFICATION_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return;
    for (const id of parsed) {
      if (typeof id === 'string' && id) {
        deliveredNotificationIds.add(id);
      }
    }
  } catch {
    // ignore corrupted local cache
  }
}

function persistDeliveredNotificationIds() {
  if (typeof window === 'undefined') return;
  try {
    const ids = Array.from(deliveredNotificationIds);
    const trimmed = ids.slice(Math.max(0, ids.length - MAX_PERSISTED_DELIVERED_IDS));
    window.localStorage.setItem(DELIVERED_NOTIFICATION_STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    // ignore local persistence failures
  }
}

function rememberDeliveredNotificationId(id: string) {
  if (!id) return;
  if (deliveredNotificationIds.has(id)) return;
  deliveredNotificationIds.add(id);
  persistDeliveredNotificationIds();
}

loadDeliveredNotificationIds();

function emitDesktopAlertToast(title: string, body: string) {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent('taskos:desktop-alert', { detail: { title, body } }));
}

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

type SoundStep = {
  offset: number;
  durationMs: number;
  frequency: number;
  volume?: number;
  type?: OscillatorType;
};

const SOUND_PATTERNS: Record<NotificationSoundPreset, SoundStep[]> = {
  bamboo: [
    { offset: 0, durationMs: 130, frequency: 784, volume: 0.08 },
    { offset: 0.18, durationMs: 180, frequency: 1046, volume: 0.09 }
  ],
  bell: [
    { offset: 0, durationMs: 220, frequency: 880, volume: 0.08 },
    { offset: 0.28, durationMs: 320, frequency: 1174, volume: 0.07 }
  ],
  chime: [
    { offset: 0, durationMs: 110, frequency: 988, volume: 0.08, type: 'triangle' },
    { offset: 0.16, durationMs: 110, frequency: 1318, volume: 0.08, type: 'triangle' },
    { offset: 0.32, durationMs: 180, frequency: 1568, volume: 0.07, type: 'triangle' }
  ],
  crystal: [
    { offset: 0, durationMs: 120, frequency: 1318, volume: 0.07, type: 'triangle' },
    { offset: 0.14, durationMs: 220, frequency: 1760, volume: 0.06, type: 'triangle' }
  ],
  drop: [
    { offset: 0, durationMs: 90, frequency: 1174, volume: 0.07 },
    { offset: 0.12, durationMs: 140, frequency: 784, volume: 0.06 }
  ],
  echo: [
    { offset: 0, durationMs: 140, frequency: 740, volume: 0.07 },
    { offset: 0.2, durationMs: 140, frequency: 988, volume: 0.06 },
    { offset: 0.42, durationMs: 180, frequency: 740, volume: 0.04 }
  ],
  harp: [
    { offset: 0, durationMs: 110, frequency: 659, volume: 0.06, type: 'triangle' },
    { offset: 0.14, durationMs: 110, frequency: 880, volume: 0.07, type: 'triangle' },
    { offset: 0.28, durationMs: 180, frequency: 1318, volume: 0.07, type: 'triangle' }
  ],
  pulse: [
    { offset: 0, durationMs: 100, frequency: 622, volume: 0.08, type: 'square' },
    { offset: 0.14, durationMs: 100, frequency: 622, volume: 0.08, type: 'square' },
    { offset: 0.32, durationMs: 180, frequency: 932, volume: 0.07 }
  ],
  soft: [
    { offset: 0, durationMs: 160, frequency: 698, volume: 0.05, type: 'triangle' },
    { offset: 0.22, durationMs: 220, frequency: 932, volume: 0.05, type: 'triangle' }
  ],
  wood: [
    { offset: 0, durationMs: 90, frequency: 440, volume: 0.06, type: 'square' },
    { offset: 0.14, durationMs: 90, frequency: 494, volume: 0.05, type: 'square' },
    { offset: 0.28, durationMs: 120, frequency: 523, volume: 0.05, type: 'square' }
  ]
};

function resolvePlaybackVolume(volume: number) {
  if (!Number.isFinite(volume)) return 1;
  return Math.max(0, Math.min(1.8, volume * 4));
}

function schedulePattern(ctx: AudioContext, startAt: number, steps: SoundStep[]) {
  for (const step of steps) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = step.type ?? 'sine';
    osc.frequency.setValueAtTime(step.frequency, startAt + step.offset);
    gain.gain.setValueAtTime(0.0001, startAt + step.offset);
    gain.gain.exponentialRampToValueAtTime(step.volume ?? 0.08, startAt + step.offset + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, startAt + step.offset + step.durationMs / 1000);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(startAt + step.offset);
    osc.stop(startAt + step.offset + step.durationMs / 1000 + 0.02);
  }
}

async function playCustomSound(dataUrl: string, volume: number) {
  if (typeof window === 'undefined') return;
  try {
    const audio = new Audio(dataUrl);
    audio.volume = resolvePlaybackVolume(volume);
    await audio.play();
  } catch {
    // ignore playback failures
  }
}

function resolvePreset(kind: 'reminder' | 'pomodoro', prefs: NotificationPrefs): NotificationSoundPreset | 'custom' {
  if (kind === 'pomodoro') return prefs.pomodoroSoundPreset || prefs.soundPreset;
  return prefs.reminderSoundPreset || prefs.soundPreset;
}

async function playAlertSound(kind: 'reminder' | 'pomodoro', prefs: NotificationPrefs) {
  if (!prefs.soundEnabled) return;
  const selectedPreset = resolvePreset(kind, prefs);
  if (selectedPreset === 'custom' && prefs.customSoundDataUrl) {
    await playCustomSound(prefs.customSoundDataUrl, prefs.soundVolume);
    return;
  }

  const ctx = await resumeAudioContext();
  if (!ctx || ctx.state !== 'running') return;

  const startAt = ctx.currentTime + 0.02;
  const playbackVolume = resolvePlaybackVolume(prefs.soundVolume);
  const pattern = SOUND_PATTERNS[selectedPreset === 'custom' ? 'bamboo' : selectedPreset].map((step) => ({
    ...step,
    volume: (step.volume ?? 0.08) * playbackVolume
  }));
  if (kind === 'pomodoro') {
    const pomodoroPattern = [
      ...pattern,
      ...pattern.map((step) => ({
        ...step,
        offset: step.offset + 0.42,
        volume: Math.min((step.volume ?? 0.08) * 0.92, 0.18)
      }))
    ];
    schedulePattern(ctx, startAt, pomodoroPattern);
    return;
  }
  schedulePattern(ctx, startAt, pattern);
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
  const prefs = getSavedNotificationPrefs();
  const jobs: Promise<unknown>[] = [];
  const platform = await getPlatform();
  if (prefs.cardEnabled) {
    // Always emit the in-app desktop card while the app is running so
    // reminders remain visible even if macOS decides not to surface a banner.
    emitDesktopAlertToast(title, body);
    try {
      await platform.notify(title, body, { sound: platform.isDesktop() && prefs.soundEnabled });
    } catch {
      // ignore native notification failures; the in-app card is already shown
    }
  }
  if (prefs.soundEnabled) {
    jobs.push(playAlertSound(kind, prefs));
  }
  if (jobs.length === 0) return;
  await Promise.allSettled(jobs);
}

export async function previewNotificationSound(kind: 'reminder' | 'pomodoro' = 'reminder', prefs?: NotificationPrefs) {
  await playAlertSound(kind, prefs ?? getSavedNotificationPrefs());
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

function taskAssignedAlertCopy(notification: any): { title: string; body: string } | null {
  if (!notification || notification.type !== 'task.assigned') return null;

  const payload = (notification.payload ?? {}) as Record<string, unknown>;
  const taskTitle = String(payload.task_title ?? '').trim();
  return {
    title: '任务已指派给你',
    body: taskTitle || '你有一条新任务指派，打开 Task OS 查看详情。'
  };
}

function taskNotifyAlertCopy(notification: any): { title: string; body: string } | null {
  if (!notification || notification.type !== 'task.notify') return null;

  const payload = (notification.payload ?? {}) as Record<string, unknown>;
  const taskTitle = String(payload.task_title ?? '').trim();
  return {
    title: '你被设为通知人',
    body: taskTitle || '有一条与你相关的任务需要你关注。'
  };
}

function taskWatcherAddedAlertCopy(notification: any): { title: string; body: string } | null {
  if (!notification || notification.type !== 'task.watcher.added') return null;

  const payload = (notification.payload ?? {}) as Record<string, unknown>;
  const taskTitle = String(payload.task_title ?? '').trim();
  return {
    title: '你被加入关注',
    body: taskTitle || '有一条任务已将你加入关注列表。'
  };
}

function notificationAlertCopy(notification: any): { title: string; body: string } | null {
  return (
    reminderAlertCopy(notification) ??
    taskAssignedAlertCopy(notification) ??
    taskNotifyAlertCopy(notification) ??
    taskWatcherAddedAlertCopy(notification)
  );
}

export async function handleDesktopServerEventAlert(ev: ServerEvent) {
  if (!isDesktop()) return;

  const notification = readNotificationObject(ev);
  if (!notification) return;

  const dedupeId = String(notification.id ?? notification.dedupeKey ?? '');
  if (!dedupeId || deliveredNotificationIds.has(dedupeId)) return;

  const copy = notificationAlertCopy(notification);
  if (!copy) return;

  rememberDeliveredNotificationId(dedupeId);
  await fireDesktopAlert('reminder', copy.title, copy.body);
}

export async function checkDesktopNotificationAlerts() {
  if (!isDesktop()) return;

  const result = await api.notifications('pending');
  const notifications = Array.isArray(result?.notifications) ? result.notifications : [];
  const ordered = notifications.slice().sort((a, b) => {
    const aTime = new Date(a?.deliveredAt ?? a?.createdAt ?? 0).getTime();
    const bTime = new Date(b?.deliveredAt ?? b?.createdAt ?? 0).getTime();
    return aTime - bTime;
  });

  for (const notification of ordered) {
    const dedupeId = String(notification?.id ?? notification?.dedupeKey ?? '');
    if (!dedupeId || deliveredNotificationIds.has(dedupeId)) continue;

    const copy = notificationAlertCopy(notification);
    if (!copy) continue;

    rememberDeliveredNotificationId(dedupeId);
    await fireDesktopAlert('reminder', copy.title, copy.body);
  }
}

export async function tickDesktopRemindersIfNeeded(minIntervalMs = 5000) {
  if (!isDesktop()) return;
  const now = Date.now();
  if (reminderTickInFlight) return reminderTickInFlight;
  if (now - lastReminderTickAt < minIntervalMs) return;

  reminderTickInFlight = (async () => {
    try {
      await api.tickReminders(50);
      lastReminderTickAt = Date.now();
    } finally {
      reminderTickInFlight = null;
    }
  })();

  return reminderTickInFlight;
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
