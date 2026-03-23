import React, { useState, useRef } from 'react';
import { auth, ApiError } from '../api/client';
import { isDesktop as isDesktopRuntime } from '../platform';

interface LoginPageProps {
  onLoginSuccess: () => void;
}

type Mode = 'login' | 'register';
const DESKTOP_UI_BADGE = 'NEW · 2026-03-03';
const DOWNLOAD_LINKS = [
  { label: 'Windows 下载', href: '/downloads/task-os-0.1.0-x64-setup.exe' },
  { label: 'mac 下载', href: '/downloads/task-os-0.1.0-aarch64.dmg' }
] as const;

function toZhAuthMessage(raw: string | undefined, code?: string): string {
  if (code === 'UNAUTHORIZED') return '邮箱或密码错误';
  if (code === 'BAD_REQUEST') return '请求参数不正确，请检查后重试';
  const text = String(raw ?? '').trim();
  if (!text) return '登录失败，请检查邮箱和密码';
  const lower = text.toLowerCase();
  if (lower.includes('invalid email or password')) return '邮箱或密码错误';
  if (lower.includes('invalid or revoked token')) return '登录已失效，请重新登录';
  if (lower.includes('unauthorized')) return '未授权，请重新登录';
  if (lower.includes('registration failed')) return '注册失败，请稍后重试';
  if (lower.includes('register failed')) return '注册失败，请稍后重试';
  if (lower.includes('already exists')) return '该邮箱已注册，请直接登录';
  if (lower.includes('email already')) return '该邮箱已注册，请直接登录';
  return text;
}

export function LoginPage({ onLoginSuccess }: LoginPageProps) {
  const [mode, setMode] = useState<Mode>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const passwordInputRef = useRef<HTMLInputElement>(null);

  const validateEmail = (email: string): boolean => {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
  };

  const normalizeText = (value: string): string => {
    return value.normalize('NFKC').replace(/[\u200B-\u200D\uFEFF]/g, '');
  };

  const validatePassword = (password: string): boolean => {
    return password.length >= 6;
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSuccess(null);

    const normalizedEmail = normalizeText(email).trim().toLowerCase();

    if (!normalizedEmail) {
      setError('请输入邮箱地址');
      return;
    }
    if (!validateEmail(normalizedEmail)) {
      setError('请输入有效的邮箱地址');
      return;
    }
    if (!password) {
      setError('请输入密码');
      return;
    }

    setLoading(true);

    try {
      await auth.loginWithPassword(normalizedEmail, password);
      onLoginSuccess();
    } catch (err) {
      const apiError = err as ApiError & { message?: string };
      const msg = toZhAuthMessage(apiError.error?.message || apiError.message, apiError.error?.code);
      const requestId = apiError.error?.request_id;
      setError(requestId ? `${msg} (request_id: ${requestId})` : msg);
    } finally {
      setLoading(false);
    }
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSuccess(null);

    const normalizedEmail = normalizeText(email).trim().toLowerCase();
    const normalizedDisplayName = normalizeText(displayName).trim();

    if (!normalizedEmail) {
      setError('请输入邮箱地址');
      return;
    }
    if (!validateEmail(normalizedEmail)) {
      setError('请输入有效的邮箱地址');
      return;
    }
    if (!validatePassword(password)) {
      setError('密码长度至少为6位');
      return;
    }
    if (password !== confirmPassword) {
      setError('两次输入的密码不一致');
      return;
    }
    if (!normalizedDisplayName) {
      setError('请输入昵称');
      return;
    }

    setLoading(true);

    try {
      const result = await auth.register(normalizedEmail, password, normalizedDisplayName);
      // Desktop register returns token and can directly enter authenticated state.
      if (result?.token) {
        onLoginSuccess();
        return;
      }
      setSuccess('注册成功！欢迎邮件已发送到您的邮箱，请查收。');
      // 清空密码
      setPassword('');
      setConfirmPassword('');
      // 切换到登录模式
      setTimeout(() => {
        setMode('login');
        setSuccess(null);
      }, 2000);
    } catch (err) {
      const apiError = err as ApiError & { message?: string };
      const msg = toZhAuthMessage(apiError.error?.message || apiError.message, apiError.error?.code) || '注册失败';
      const requestId = apiError.error?.request_id;
      setError(requestId ? `${msg} (request_id: ${requestId})` : msg);
    } finally {
      setLoading(false);
    }
  };

  const switchMode = () => {
    setMode(mode === 'login' ? 'register' : 'login');
    setError(null);
    setSuccess(null);
    setPassword('');
    setConfirmPassword('');
  };

  return (
    <div style={styles.container}>
      <div style={styles.downloadActions}>
        {DOWNLOAD_LINKS.map((link) => (
          <a
            key={link.href}
            href={link.href}
            style={styles.downloadButton}
            download
          >
            {link.label}
          </a>
        ))}
      </div>
      <div style={styles.card}>
        <div style={styles.logo}>
          <img src="/logo.png?v=20260311" alt="Task OS" style={styles.logoImage} />
          {isDesktopRuntime() ? <span style={styles.newBadge}>{DESKTOP_UI_BADGE}</span> : null}
        </div>

        {mode === 'login' ? (
          <form onSubmit={handleLogin}>
            <h2 style={styles.title}>欢迎使用</h2>
            <p style={styles.subtitle}>
              使用邮箱和密码进入您的账号
            </p>

            <div style={styles.inputGroup}>
              <label style={styles.label} htmlFor="email">邮箱</label>
              <input
                id="email"
                type="email"
                style={styles.input}
                placeholder="you@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                disabled={loading}
                autoFocus
              />
            </div>

            <div style={styles.inputGroup}>
              <label style={styles.label} htmlFor="password">密码</label>
              <input
                id="password"
                ref={passwordInputRef}
                type="password"
                style={styles.input}
                placeholder="请输入密码"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={loading}
              />
            </div>

            {error && <div style={styles.error}>{error}</div>}
            {success && <div style={styles.success}>{success}</div>}

            <button
              type="submit"
              style={{ ...styles.button, ...(loading ? styles.buttonDisabled : {}) }}
              disabled={loading}
            >
              {loading ? '处理中...' : '继续'}
            </button>

            <div style={styles.switchRow}>
              <span style={styles.switchText}>还没有账号？</span>
              <button
                type="button"
                style={styles.linkButton}
                onClick={switchMode}
                disabled={loading}
              >
                去注册
              </button>
            </div>
          </form>
        ) : (
          <form onSubmit={handleRegister}>
            <h2 style={styles.title}>注册账号</h2>
            <p style={styles.subtitle}>
              创建您的新账号
            </p>

            <div style={styles.inputGroup}>
              <label style={styles.label} htmlFor="reg-email">邮箱</label>
              <input
                id="reg-email"
                type="email"
                style={styles.input}
                placeholder="you@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                disabled={loading}
                autoFocus
              />
            </div>

            <div style={styles.inputGroup}>
              <label style={styles.label} htmlFor="reg-password">密码</label>
              <input
                id="reg-password"
                type="password"
                style={styles.input}
                placeholder="至少6位密码"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={loading}
              />
            </div>

            <div style={styles.inputGroup}>
              <label style={styles.label} htmlFor="confirm-password">确认密码</label>
              <input
                id="confirm-password"
                type="password"
                style={styles.input}
                placeholder="再次输入密码"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                disabled={loading}
              />
            </div>

            <div style={styles.inputGroup}>
              <label style={styles.label} htmlFor="displayName">昵称</label>
              <input
                id="displayName"
                type="text"
                style={styles.input}
                placeholder="您的昵称"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                disabled={loading}
              />
            </div>

            {error && <div style={styles.error}>{error}</div>}
            {success && <div style={styles.success}>{success}</div>}

            <button
              type="submit"
              style={{ ...styles.button, ...(loading ? styles.buttonDisabled : {}) }}
              disabled={loading}
            >
              {loading ? '注册中...' : '注册'}
            </button>

            <div style={styles.switchRow}>
              <span style={styles.switchText}>已有账号？</span>
              <button
                type="button"
                style={styles.linkButton}
                onClick={switchMode}
                disabled={loading}
              >
                立即进入
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  container: {
    minHeight: '100vh',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    background: 'radial-gradient(circle at top left, rgba(108, 131, 150, 0.10), transparent 28%), linear-gradient(180deg, #FBFAF6 0%, #F2EEE7 100%)',
    padding: '24px',
    position: 'relative' as const
  },
  downloadActions: {
    position: 'absolute' as const,
    top: '24px',
    right: '24px',
    display: 'flex',
    gap: '12px',
    flexWrap: 'wrap' as const,
    justifyContent: 'flex-end'
  },
  downloadButton: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: '112px',
    padding: '11px 16px',
    borderRadius: '999px',
    border: '1px solid rgba(83, 101, 116, 0.18)',
    backgroundColor: 'rgba(255, 255, 255, 0.86)',
    color: '#31404b',
    fontSize: '13px',
    fontWeight: '600',
    textDecoration: 'none',
    letterSpacing: '0.02em',
    boxShadow: '0 14px 30px rgba(31, 44, 53, 0.06)',
    backdropFilter: 'blur(10px)'
  },
  card: {
    backgroundColor: 'rgba(255, 253, 249, 0.96)',
    borderRadius: '28px',
    border: '1px solid rgba(83, 101, 116, 0.12)',
    boxShadow: '0 28px 64px rgba(31, 44, 53, 0.1)',
    padding: '44px 40px 36px',
    width: '100%',
    maxWidth: '420px',
    marginTop: '36px',
    backdropFilter: 'blur(12px)'
  },
  logo: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: '28px'
  },
  logoImage: {
    width: '90px',
    height: '30px',
    display: 'block',
    objectFit: 'contain' as const
  },
  newBadge: {
    marginLeft: '10px',
    padding: '4px 10px',
    borderRadius: '999px',
    backgroundColor: '#E6EDF3',
    color: '#546D80',
    fontSize: '10px',
    fontWeight: '700',
    letterSpacing: '0.08em'
  },
  title: {
    fontSize: '28px',
    fontWeight: '600',
    color: '#1F2C35',
    marginBottom: '10px',
    letterSpacing: '-0.03em',
    textAlign: 'center' as const
  },
  subtitle: {
    fontSize: '14px',
    color: '#64707C',
    marginBottom: '28px',
    lineHeight: 1.6,
    textAlign: 'center' as const
  },
  inputGroup: {
    marginBottom: '18px'
  },
  label: {
    display: 'block',
    fontSize: '13px',
    fontWeight: '600',
    color: '#4A5863',
    marginBottom: '8px',
    letterSpacing: '0.02em'
  },
  input: {
    width: '100%',
    padding: '13px 16px',
    fontSize: '15px',
    border: '1px solid rgba(83, 101, 116, 0.14)',
    borderRadius: '16px',
    outline: 'none',
    transition: 'border-color 0.2s, box-shadow 0.2s, background-color 0.2s',
    boxSizing: 'border-box' as const,
    backgroundColor: '#F6F8FA',
    color: '#22313B'
  },
  button: {
    width: '100%',
    padding: '14px',
    fontSize: '15px',
    fontWeight: '600',
    color: '#F8FBFF',
    background: 'linear-gradient(135deg, #5C768B 0%, #465D70 100%)',
    border: 'none',
    borderRadius: '16px',
    cursor: 'pointer',
    transition: 'transform 0.2s, box-shadow 0.2s',
    marginTop: '10px',
    boxShadow: '0 16px 28px rgba(69, 93, 112, 0.22)',
    letterSpacing: '0.02em'
  },
  buttonDisabled: {
    background: '#9AA7B2',
    cursor: 'not-allowed'
  },
  error: {
    padding: '12px',
    marginBottom: '16px',
    fontSize: '14px',
    color: '#A04E4E',
    backgroundColor: '#F7E9E7',
    borderRadius: '14px',
    border: '1px solid rgba(160, 78, 78, 0.14)',
    textAlign: 'center' as const
  },
  success: {
    padding: '12px',
    marginBottom: '16px',
    fontSize: '14px',
    color: '#557263',
    backgroundColor: '#EAF3EE',
    borderRadius: '14px',
    border: '1px solid rgba(85, 114, 99, 0.14)',
    textAlign: 'center' as const
  },
  switchRow: {
    display: 'flex',
    justifyContent: 'center',
    alignItems: 'center',
    marginTop: '22px',
    gap: '8px'
  },
  switchText: {
    fontSize: '14px',
    color: '#6B7783'
  },
  linkButton: {
    background: 'none',
    border: 'none',
    color: '#556F84',
    fontSize: '14px',
    fontWeight: '600',
    cursor: 'pointer',
    padding: '0'
  },
};
