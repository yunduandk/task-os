import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter, HashRouter } from 'react-router-dom';
import App from './ui/App';
import './ui/theme.css';
import './ui/wabi-sabi.css';
import { isDesktop } from './platform';
import { loadDesktopToken } from './api/client';
import { applyTheme, getSavedTheme } from './ui/theme';

// Tauri WKWebView doesn't support pushState — use HashRouter for desktop
const Router = isDesktop() ? HashRouter : BrowserRouter;
const RECOVER_KEY = 'taskos_load_recovered_once';

function isRecoverableLoadError(err: unknown): boolean {
  const msg = String((err as any)?.message ?? err ?? '');
  return /Load failed|ChunkLoadError|Failed to fetch dynamically imported module/i.test(msg);
}

function setupLoadRecovery() {
  if (typeof window === 'undefined') return;
  const tryRecover = (err: unknown) => {
    if (!isRecoverableLoadError(err)) return;
    if (sessionStorage.getItem(RECOVER_KEY)) return;
    sessionStorage.setItem(RECOVER_KEY, '1');
    window.location.reload();
  };
  window.addEventListener('error', (e) => tryRecover((e as ErrorEvent).error ?? (e as ErrorEvent).message));
  window.addEventListener('unhandledrejection', (e) => tryRecover((e as PromiseRejectionEvent).reason));
}

async function bootstrap() {
  applyTheme(getSavedTheme());
  setupLoadRecovery();
  await loadDesktopToken();
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <Router>
        <App />
      </Router>
    </React.StrictMode>
  );
}

bootstrap();
