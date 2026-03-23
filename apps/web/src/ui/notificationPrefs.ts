export type NotificationSoundPreset =
  | 'bamboo'
  | 'bell'
  | 'chime'
  | 'crystal'
  | 'drop'
  | 'echo'
  | 'harp'
  | 'pulse'
  | 'soft'
  | 'wood';

export type NotificationPrefs = {
  soundEnabled: boolean;
  cardEnabled: boolean;
  soundPreset: NotificationSoundPreset | 'custom';
  reminderSoundPreset: NotificationSoundPreset | 'custom';
  pomodoroSoundPreset: NotificationSoundPreset | 'custom';
  soundVolume: number;
  customSoundDataUrl?: string;
  customSoundName?: string;
};

export const NOTIFICATION_PREFS_KEY = 'taskos_notification_prefs';
export const MAX_CUSTOM_SOUND_BYTES = 1024 * 1024;

export const NOTIFICATION_SOUND_PRESETS: Array<{
  id: NotificationSoundPreset;
  label: string;
  description: string;
  sampleLabel: string;
}> = [
  { id: 'bamboo', label: '竹音', description: '清脆两段，适合提醒', sampleLabel: '试听示意：短促、清亮' },
  { id: 'bell', label: '铃响', description: '偏传统铃声', sampleLabel: '试听示意：清晰铃感' },
  { id: 'chime', label: '风铃', description: '轻快三连音', sampleLabel: '试听示意：轻快、透亮' },
  { id: 'crystal', label: '晶石', description: '明亮高频提示', sampleLabel: '试听示意：高频、聚焦' },
  { id: 'drop', label: '水滴', description: '短促轻响', sampleLabel: '试听示意：轻点一下' },
  { id: 'echo', label: '回声', description: '带尾音层次', sampleLabel: '试听示意：带回响尾音' },
  { id: 'harp', label: '弦音', description: '柔和上扬', sampleLabel: '试听示意：柔和上扬' },
  { id: 'pulse', label: '脉冲', description: '节奏感更强', sampleLabel: '试听示意：节奏更明显' },
  { id: 'soft', label: '轻语', description: '适合低打扰场景', sampleLabel: '试听示意：更轻、更柔' },
  { id: 'wood', label: '木声', description: '偏沉稳短击', sampleLabel: '试听示意：木质敲击感' }
];

export const DEFAULT_NOTIFICATION_PREFS: NotificationPrefs = {
  soundEnabled: true,
  cardEnabled: true,
  soundPreset: 'bamboo',
  reminderSoundPreset: 'bamboo',
  pomodoroSoundPreset: 'harp',
  soundVolume: 0.7
};

function normalizePrefs(raw: unknown): NotificationPrefs {
  if (!raw || typeof raw !== 'object') return DEFAULT_NOTIFICATION_PREFS;
  const value = raw as Partial<NotificationPrefs>;
  const isValidPreset = (preset: unknown) =>
    preset === 'custom' || NOTIFICATION_SOUND_PRESETS.some((item) => item.id === preset);
  const preset = value.soundPreset;
  const validPreset = isValidPreset(preset);
  const reminderPreset = isValidPreset(value.reminderSoundPreset)
    ? (value.reminderSoundPreset as NotificationPrefs['reminderSoundPreset'])
    : (validPreset ? (preset as NotificationPrefs['soundPreset']) : DEFAULT_NOTIFICATION_PREFS.reminderSoundPreset);
  const pomodoroPreset = isValidPreset(value.pomodoroSoundPreset)
    ? (value.pomodoroSoundPreset as NotificationPrefs['pomodoroSoundPreset'])
    : reminderPreset;
  const nextVolume = Number(value.soundVolume);
  return {
    soundEnabled: value.soundEnabled !== false,
    cardEnabled: value.cardEnabled !== false,
    soundPreset: validPreset ? (preset as NotificationPrefs['soundPreset']) : DEFAULT_NOTIFICATION_PREFS.soundPreset,
    reminderSoundPreset: reminderPreset,
    pomodoroSoundPreset: pomodoroPreset,
    soundVolume: Number.isFinite(nextVolume) ? Math.max(0, Math.min(1, nextVolume)) : DEFAULT_NOTIFICATION_PREFS.soundVolume,
    customSoundDataUrl: typeof value.customSoundDataUrl === 'string' ? value.customSoundDataUrl : undefined,
    customSoundName: typeof value.customSoundName === 'string' ? value.customSoundName : undefined
  };
}

export function getSavedNotificationPrefs(): NotificationPrefs {
  if (typeof window === 'undefined') return DEFAULT_NOTIFICATION_PREFS;
  try {
    const raw = window.localStorage.getItem(NOTIFICATION_PREFS_KEY);
    if (!raw) return DEFAULT_NOTIFICATION_PREFS;
    return normalizePrefs(JSON.parse(raw));
  } catch {
    return DEFAULT_NOTIFICATION_PREFS;
  }
}

export function persistNotificationPrefs(next: NotificationPrefs) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(NOTIFICATION_PREFS_KEY, JSON.stringify(normalizePrefs(next)));
  } catch {
    // ignore localStorage failures
  }
}
