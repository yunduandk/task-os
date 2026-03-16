import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
// https://tauri.app/start/frontend/vite/
const host = process.env.TAURI_DEV_HOST;
export default defineConfig({
    plugins: [react()],
    resolve: {
        extensions: ['.mjs', '.ts', '.tsx', '.js', '.jsx', '.json']
    },
    // Vite options tailored for Tauri development
    clearScreen: false,
    server: {
        host: host || '127.0.0.1',
        port: 5173,
        strictPort: true,
        hmr: host ? { protocol: 'ws', host, port: 5174 } : undefined,
        watch: {
            ignored: ['**/src-tauri/**']
        }
    },
    // Environment variables prefixed with TAURI_ENV_ are available in the frontend
    envPrefix: ['VITE_', 'TAURI_ENV_']
});
