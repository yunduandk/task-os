import fs from 'node:fs/promises';
import path from 'node:path';
import { execSync } from 'node:child_process';

export default async function globalSetup() {
  const repoRoot = path.resolve(process.cwd(), '../..');
  const webOrigin = process.env.PLAYWRIGHT_WEB_URL ?? 'http://localhost:5173';

  // Ensure schema + demo tokens exist (relies on local Postgres from docker-compose).
  execSync('pnpm -C apps/api db:migrate', { cwd: repoRoot, stdio: 'inherit' });
  execSync('pnpm -C apps/api seed', { cwd: repoRoot, stdio: 'inherit' });

  const tokensPath = path.join(repoRoot, 'apps', 'api', '.dev.tokens.json');
  const raw = await fs.readFile(tokensPath, 'utf8');
  const json = JSON.parse(raw);
  const token = json?.tokens?.human;
  if (!token) {
    throw new Error('Missing human token from apps/api/.dev.tokens.json');
  }

  const outDir = path.join(process.cwd(), '.playwright');
  await fs.mkdir(outDir, { recursive: true });

  const storageState = {
    cookies: [],
    origins: [
      {
        origin: webOrigin,
        localStorage: [{ name: 'task_os_token', value: token }]
      }
    ]
  };

  await fs.writeFile(path.join(outDir, 'storageState.json'), JSON.stringify(storageState, null, 2), 'utf8');
}
