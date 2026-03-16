import React, { useState, useRef } from 'react';
import { auth, ApiError } from '../api/client';
import { isDesktop as isDesktopRuntime } from '../platform';

interface LoginPageProps {
  onLoginSuccess: () => void;
}

type Mode = 'login' | 'register';
const DESKTOP_UI_BADGE = 'NEW · 2026-03-03';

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
    backgroundColor: '#f5f5f5',
    padding: '20px'
  },
  card: {
    backgroundColor: 'white',
    borderRadius: '12px',
    boxShadow: '0 4px 24px rgba(0, 0, 0, 0.1)',
    padding: '40px',
    width: '100%',
    maxWidth: '400px'
  },
  logo: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: '24px'
  },
  logoImage: {
    width: '90px',
    height: '30px',
    display: 'block',
    objectFit: 'contain' as const
  },
  newBadge: {
    marginLeft: '10px',
    padding: '2px 8px',
    borderRadius: '999px',
    backgroundColor: '#EF4444',
    color: '#fff',
    fontSize: '11px',
    fontWeight: '700',
    letterSpacing: '0.4px'
  },
  title: {
    fontSize: '20px',
    fontWeight: '600',
    color: '#111',
    marginBottom: '8px',
    textAlign: 'center' as const
  },
  subtitle: {
    fontSize: '14px',
    color: '#666',
    marginBottom: '24px',
    textAlign: 'center' as const
  },
  inputGroup: {
    marginBottom: '16px'
  },
  label: {
    display: 'block',
    fontSize: '14px',
    fontWeight: '500',
    color: '#333',
    marginBottom: '6px'
  },
  input: {
    width: '100%',
    padding: '12px 16px',
    fontSize: '16px',
    border: '1px solid #ddd',
    borderRadius: '8px',
    outline: 'none',
    transition: 'border-color 0.2s',
    boxSizing: 'border-box' as const
  },
  button: {
    width: '100%',
    padding: '14px',
    fontSize: '16px',
    fontWeight: '600',
    color: 'white',
    backgroundColor: '#4F46E5',
    border: 'none',
    borderRadius: '8px',
    cursor: 'pointer',
    transition: 'background-color 0.2s',
    marginTop: '8px'
  },
  buttonDisabled: {
    backgroundColor: '#a5a5a5',
    cursor: 'not-allowed'
  },
  error: {
    padding: '12px',
    marginBottom: '16px',
    fontSize: '14px',
    color: '#DC2626',
    backgroundColor: '#FEE2E2',
    borderRadius: '8px',
    textAlign: 'center' as const
  },
  success: {
    padding: '12px',
    marginBottom: '16px',
    fontSize: '14px',
    color: '#059669',
    backgroundColor: '#ECFDF5',
    borderRadius: '8px',
    textAlign: 'center' as const
  },
  switchRow: {
    display: 'flex',
    justifyContent: 'center',
    alignItems: 'center',
    marginTop: '20px',
    gap: '8px'
  },
  switchText: {
    fontSize: '14px',
    color: '#666'
  },
  linkButton: {
    background: 'none',
    border: 'none',
    color: '#4F46E5',
    fontSize: '14px',
    fontWeight: '500',
    cursor: 'pointer',
    padding: '0'
  },
};
