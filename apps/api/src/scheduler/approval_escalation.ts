import { and, eq, isNotNull, isNull, lte, sql } from 'drizzle-orm';
import { approvals, changesets, workspaceApprovalSettings, outboxEvents, workspaceMembers } from '../db/schema.js';
import { incCounter } from '../obs/metrics.js';

function addMinutes(date: Date, minutes: number): Date {
  return new Date(date.getTime() + minutes * 60 * 1000);
}

export async function tickApprovalEscalation(opts: {
  db: any;
  workspaceId: string;
  log?: (obj: any, msg: string) => void;
}): Promise<{ escalated: number; expired: number }> {
  const { db, workspaceId, log } = opts;
  const now = new Date();

  let escalated = 0;
  let expired = 0;

  // Load workspace approval settings
  const [settings] = await db
    .select()
    .from(workspaceApprovalSettings)
    .where(eq(workspaceApprovalSettings.workspaceId, workspaceId))
    .limit(1);

  const escalateAfterMinutes = settings?.escalateAfterMinutes;
  const defaultTtlMinutes = settings?.defaultTtlMinutes;

  // Find pending approvals that might need escalation
  const pendingApprovals = await db
    .select({ approval: approvals, changeset: changesets })
    .from(approvals)
    .innerJoin(changesets, eq(approvals.changesetId, changesets.id))
    .where(
      and(
        eq(approvals.workspaceId, workspaceId),
        eq(approvals.decision, 'pending'),
        isNotNull(changesets.riskScore)
      )
    );

  for (const row of pendingApprovals) {
    const approval = row.approval as any;
    const cs = row.changeset as any;
    const createdAt = new Date(approval.createdAt);

    // Check for expiration (TTL)
    if (approval.expiresAt) {
      const expiresAt = new Date(approval.expiresAt);
      if (expiresAt <= now) {
        // Already expired - mark as rejected
        await db
          .update(approvals)
          .set({ decision: 'rejected', decidedAt: now, reason: 'Approval expired (TTL)' })
          .where(eq(approvals.id, approval.id));

        await db
          .update(changesets)
          .set({ status: 'rejected', updatedAt: now })
          .where(eq(changesets.id, cs.id));

        expired += 1;
        incCounter('approvals_expired', {}, 1);

        // Emit event
        await db.insert(outboxEvents).values({
          workspaceId,
          eventType: 'approval.expired',
          aggregateType: 'approval',
          aggregateId: approval.id,
          payload: { approval_id: approval.id, changeset_id: cs.id }
        });

        if (log) log({ approval_id: approval.id, changeset_id: cs.id }, 'approval.expired');
        continue;
      }
    }

    // Check for SLA breach
    if (approval.slaDueAt) {
      const slaDueAt = new Date(approval.slaDueAt);
      if (slaDueAt <= now && !approval.slaBreached) {
        // Mark SLA as breached
        await db
          .update(approvals)
          .set({ slaBreached: true } as any)
          .where(eq(approvals.id, approval.id));

        if (log) log({ approval_id: approval.id, changeset_id: cs.id }, 'approval.sla_breach');
      }
    }

    // Check for escalation
    if (escalateAfterMinutes && !approval.escalatedAt) {
      const escalateAt = addMinutes(createdAt, escalateAfterMinutes);
      if (escalateAt <= now) {
        // Find managers/bosses to escalate to
        const admins = await db
          .select({ userId: workspaceMembers.userId })
          .from(workspaceMembers)
          .where(
            and(
              eq(workspaceMembers.workspaceId, workspaceId),
              sql`${workspaceMembers.role} IN ('manager', 'boss')`
            )
          );

        if (admins.length) {
          // Mark as escalated
          await db
            .update(approvals)
            .set({ escalatedAt: now } as any)
            .where(eq(approvals.id, approval.id));

          escalated += 1;
          incCounter('approvals_escalated', {}, 1);

          // Emit escalation event
          await db.insert(outboxEvents).values({
            workspaceId,
            eventType: 'approval.escalated',
            aggregateType: 'approval',
            aggregateId: approval.id,
            payload: {
              approval_id: approval.id,
              changeset_id: cs.id,
              escalated_after_minutes: escalateAfterMinutes,
              admin_count: admins.length
            }
          });

          if (log) log({ approval_id: approval.id, changeset_id: cs.id }, 'approval.escalated');
        }
      }
    }
  }

  return { escalated, expired };
}

export function startApprovalEscalationWorker(opts: {
  db: any;
  intervalMs?: number;
  log?: (obj: any, msg: string) => void;
}) {
  const intervalMs = Math.max(60_000, Number(opts.intervalMs ?? 300_000)); // Default 5 min
  let stopped = false;

  async function runOnce() {
    if (stopped) return;

    try {
      // Get all workspaces that have approval settings with escalation enabled
      const workspaces = await opts.db
        .select({ workspaceId: workspaceApprovalSettings.workspaceId })
        .from(workspaceApprovalSettings)
        .where(isNotNull(workspaceApprovalSettings.escalateAfterMinutes));

      for (const ws of workspaces as any[]) {
        await tickApprovalEscalation({
          db: opts.db,
          workspaceId: ws.workspaceId,
          log: opts.log
        });
      }
    } catch (err: any) {
      if (opts.log) opts.log({ err: err.message }, 'approval.escalation.error');
    }
  }

  const timer = setInterval(() => {
    runOnce().catch(() => {});
  }, intervalMs);

  runOnce().catch(() => {});

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
