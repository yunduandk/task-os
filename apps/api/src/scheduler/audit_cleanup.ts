import { and, eq, lte, sql } from 'drizzle-orm';
import { auditEvents, workspaceAuditSettings } from '../db/schema.js';
import { incCounter } from '../obs/metrics.js';

export async function tickAuditCleanup(opts: {
  db: any;
  workspaceId: string;
  log?: (obj: any, msg: string) => void;
}): Promise<{ deleted: number }> {
  const { db, workspaceId, log } = opts;

  // Get audit settings for this workspace
  const [settings] = await db
    .select()
    .from(workspaceAuditSettings)
    .where(eq(workspaceAuditSettings.workspaceId, workspaceId))
    .limit(1);

  // Default to 90 days if no settings
  const retentionDays = settings?.retentionDays ?? 90;
  const autoDeleteEnabled = settings?.autoDeleteEnabled ?? true;

  if (!autoDeleteEnabled) {
    return { deleted: 0 };
  }

  // Calculate cutoff date
  const cutoffDate = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);

  // Delete old audit events
  const result = await db
    .delete(auditEvents)
    .where(
      and(
        eq(auditEvents.workspaceId, workspaceId),
        lte(auditEvents.createdAt, cutoffDate)
      )
    )
    .returning({ id: auditEvents.id });

  const deleted = result.length;

  if (deleted > 0) {
    incCounter('audit_events_deleted', { workspace_id: workspaceId }, deleted);

    // Update last cleanup time
    await db
      .insert(workspaceAuditSettings)
      .values({
        workspaceId,
        retentionDays,
        autoDeleteEnabled,
        lastCleanupAt: new Date()
      })
      .onConflictDoUpdate({
        target: workspaceAuditSettings.workspaceId,
        set: { lastCleanupAt: new Date(), updatedAt: new Date() }
      });

    if (log) {
      log({ workspace_id: workspaceId, deleted, retention_days: retentionDays }, 'audit.cleanup');
    }
  }

  return { deleted };
}

export function startAuditCleanupWorker(opts: {
  db: any;
  intervalMs?: number;
  log?: (obj: any, msg: string) => void;
}) {
  const intervalMs = Math.max(60_000, Number(opts.intervalMs ?? 24 * 60 * 60 * 1000)); // Default 24 hours
  let stopped = false;

  async function runOnce() {
    if (stopped) return;

    try {
      // Get all workspaces with audit settings
      const workspaces = await opts.db
        .select({ workspaceId: workspaceAuditSettings.workspaceId })
        .from(workspaceAuditSettings)
        .where(sql`${workspaceAuditSettings.autoDeleteEnabled} = true`);

      for (const ws of workspaces as any[]) {
        await tickAuditCleanup({
          db: opts.db,
          workspaceId: ws.workspaceId,
          log: opts.log
        });
      }

      // Also run for workspaces without settings (use defaults)
      const { workspaces: wsTable } = await import('../db/schema.js');
      const allWorkspaces = await opts.db.select({ id: wsTable.id }).from(wsTable);

      for (const ws of allWorkspaces as any[]) {
        const hasSettings = workspaces.some((s: any) => s.workspaceId === ws.id);
        if (!hasSettings) {
          await tickAuditCleanup({
            db: opts.db,
            workspaceId: ws.id,
            log: opts.log
          });
        }
      }
    } catch (err: any) {
      if (opts.log) opts.log({ err: err.message }, 'audit.cleanup.error');
    }
  }

  const timer = setInterval(() => {
    runOnce().catch(() => {});
  }, intervalMs);

  // Run once on start (after a delay to let the app initialize)
  setTimeout(() => runOnce().catch(() => {}), 60_000);

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
