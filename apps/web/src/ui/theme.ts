export type AppTheme = 'wabi' | 'ink' | 'paper' | 'shield';

export const THEME_STORAGE_KEY = 'taskos_theme';

export const APP_THEMES: Array<{
  id: AppTheme;
  label: string;
  description: string;
}> = [
  { id: 'wabi', label: '侘寂', description: '温和纸感，适合日常管理与审批' },
  { id: 'ink', label: '墨夜', description: '深色高对比，适合长时间桌面办公' },
  { id: 'paper', label: '留白', description: '清爽浅色，适合信息密集浏览' },
  { id: 'shield', label: '刀盾', description: '红金对撞，强调战斗感与任务推进节奏' }
];

export function normalizeTheme(value: unknown): AppTheme {
  if (value === 'ink' || value === 'paper' || value === 'wabi' || value === 'shield') return value;
  return 'wabi';
}

export function getSavedTheme(): AppTheme {
  if (typeof window === 'undefined') return 'wabi';
  try {
    return normalizeTheme(window.localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return 'wabi';
  }
}

export function applyTheme(theme: AppTheme) {
  if (typeof document === 'undefined') return;
  const next = normalizeTheme(theme);
  document.documentElement.dataset.theme = next;
  document.body.dataset.theme = next;
  document.documentElement.style.colorScheme = next === 'ink' ? 'dark' : 'light';
}

export function persistTheme(theme: AppTheme) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // ignore
  }
}
