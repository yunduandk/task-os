import * as dotenv from 'dotenv';

import { createDb } from './db/client.js';
import { buildApp } from './app.js';
import { createPushProviderFromEnv } from './push/index.js';
import { startReminderScheduler } from './scheduler/reminders.js';
import { startOutboxPushWorker } from './scheduler/outbox_push.js';
import { startOutboxAgentBridgeWorker } from './scheduler/outbox_agent_bridge.js';
import { startPushRetryScheduler } from './scheduler/push_retry.js';
import { startApprovalEscalationWorker } from './scheduler/approval_escalation.js';

dotenv.config();

const PORT = Number(process.env.PORT ?? '8787');
const DATABASE_URL = process.env.DATABASE_URL;

if (!DATABASE_URL) {
  // eslint-disable-next-line no-console
  console.error('Missing DATABASE_URL. Copy apps/api/.env.example -> apps/api/.env');
  process.exit(1);
}

const { db, pool } = createDb(DATABASE_URL);

const app = await buildApp({
  db,
  corsOrigin: process.env.CORS_ORIGIN?.split(',').map((s) => s.trim()) ?? true,
  logPretty: Boolean(process.env.LOG_PRETTY)
});

await app.listen({ port: PORT, host: '0.0.0.0' });

app.log.info({ port: PORT }, 'API listening');

const pushProvider = createPushProviderFromEnv();
const stopScheduler = startReminderScheduler({
  db,
  intervalMs: process.env.TASK_OS_REMINDER_POLL_MS ? Number(process.env.TASK_OS_REMINDER_POLL_MS) : undefined,
  log: (obj, msg) => app.log.info(obj, msg)
});
const stopOutboxPush = startOutboxPushWorker({
  db,
  provider: pushProvider,
  intervalMs: process.env.TASK_OS_OUTBOX_POLL_MS ? Number(process.env.TASK_OS_OUTBOX_POLL_MS) : undefined,
  log: (obj, msg) => app.log.info(obj, msg)
});
const stopOutboxAgentBridge = startOutboxAgentBridgeWorker({
  db,
  intervalMs: process.env.TASK_OS_AGENT_BRIDGE_POLL_MS
    ? Number(process.env.TASK_OS_AGENT_BRIDGE_POLL_MS)
    : undefined,
  log: (obj, msg) => app.log.info(obj, msg)
});
const stopPushRetry = startPushRetryScheduler({
  db,
  provider: pushProvider,
  intervalMs: process.env.TASK_OS_PUSH_RETRY_POLL_MS ? Number(process.env.TASK_OS_PUSH_RETRY_POLL_MS) : undefined,
  log: (obj, msg) => app.log.info(obj, msg)
});
const stopApprovalEscalation = startApprovalEscalationWorker({
  db,
  intervalMs: process.env.TASK_OS_APPROVAL_ESCALATION_POLL_MS
    ? Number(process.env.TASK_OS_APPROVAL_ESCALATION_POLL_MS)
    : undefined,
  log: (obj, msg) => app.log.info(obj, msg)
});

process.on('SIGTERM', async () => {
  stopScheduler();
  stopOutboxPush();
  stopOutboxAgentBridge();
  stopPushRetry();
  stopApprovalEscalation();
  await app.close();
  await pool.end();
});
