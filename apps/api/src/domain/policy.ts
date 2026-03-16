import type { Operation } from '../db/schema.js';
import { isAgentWriteDisabled } from './emergency_switch.js';

export type PolicyDecision = {
  decision: 'ALLOW' | 'REQUIRE_APPROVAL' | 'DENY';
  riskScore: number;
  reason: string;
};

function updateTouchesSchedulingOrMove(op: Extract<Operation, { type: 'task.update' }>) {
  const keys = Object.keys(op.patch);
  return keys.includes('dueAt') || keys.includes('startAt') || keys.includes('listId');
}

function isAlwaysHighRisk(op: Operation, actorType?: 'human' | 'agent' | 'integration' | 'system') {
  if (op.type === 'task.soft_delete') {
    // AI agents can soft delete but require approval
    if (actorType === 'agent') return true;
    return true;
  }
  if (op.type === 'task.restore') {
    // AI agents restoring tasks requires approval
    if (actorType === 'agent') return true;
    return true;
  }
  if (op.type === 'task.hard_delete') {
    // Hard delete always requires approval for non-humans
    if (actorType !== 'human') return true;
    return true;
  }

  return false;
}

export function decidePolicy(opts: {
  actorType: 'human' | 'agent' | 'integration' | 'system';
  actorId?: string;
  actorScopes: string[];
  actorRole?: 'boss' | 'manager' | 'employee' | null;
  operations: Operation[];
})
  : PolicyDecision {

  // Emergency switch: block all agent writes if disabled
  if (opts.actorType === 'agent' && isAgentWriteDisabled()) {
    return {
      decision: 'DENY',
      riskScore: 100,
      reason: 'Agent writes are temporarily disabled by administrator'
    };
  }

  // Scope gate (MVP): require write scope for any operation.
  const needsWrite = opts.operations.length > 0;
  if (needsWrite && !opts.actorScopes.includes('write')) {
    return { decision: 'DENY', riskScore: 100, reason: 'Missing scope: write' };
  }

  // RBAC gate (P3): employees have limited write access, boss/manager have full access.
  if (needsWrite && (opts.actorType === 'human' || opts.actorType === 'integration')) {
    const role = opts.actorRole ?? null;
    // employee role has limited permissions (checked per-operation below)
  }

  // Simple risk scoring.
  let risk = 0;
  let requireApproval = false;
  for (const op of opts.operations) {
    if (op.type === 'approval_settings.update') {
      risk += 70;
      if (opts.actorType !== 'human') {
        return { decision: 'DENY', riskScore: 100, reason: 'Only human can manage approval settings (MVP)' };
      }
      if ((opts.actorRole ?? null) !== 'boss') {
        return { decision: 'DENY', riskScore: 100, reason: 'Boss role required to manage approval settings' };
      }
      requireApproval = true;
      continue;
    }

    if (op.type === 'workflow.create' || op.type === 'workflow.update' || op.type === 'workflow.delete') {
      risk += 70;
      if (opts.actorType !== 'human') {
        return { decision: 'DENY', riskScore: 100, reason: 'Only human can manage workflows (MVP)' };
      }
      if ((opts.actorRole ?? null) !== 'boss') {
        return { decision: 'DENY', riskScore: 100, reason: 'Boss role required to manage workflows' };
      }
      requireApproval = true;
      continue;
    }

    if (
      op.type === 'webhook.subscription.create' ||
      op.type === 'webhook.subscription.update' ||
      op.type === 'webhook.subscription.delete'
    ) {
      risk += 80;
      if (opts.actorType !== 'human') {
        return { decision: 'DENY', riskScore: 100, reason: 'Only human can manage webhooks (MVP)' };
      }
      if ((opts.actorRole ?? null) !== 'boss') {
        return { decision: 'DENY', riskScore: 100, reason: 'Boss role required to manage webhooks' };
      }
      requireApproval = true;
      continue;
    }

    if (op.type === 'task.hard_delete') {
      risk += 95;
      // Hard delete is privileged and irreversible; keep it human-only in MVP.
      if (opts.actorType !== 'human') {
        return { decision: 'DENY', riskScore: 100, reason: 'Only human can hard delete tasks (MVP)' };
      }
      if ((opts.actorRole ?? null) !== 'boss' && (opts.actorRole ?? null) !== 'manager') {
        return { decision: 'DENY', riskScore: 100, reason: 'Manager role required to hard delete tasks' };
      }
      requireApproval = true;
      continue;
    }

    // List creation: only BOSS can create lists (blocks)
    if (op.type === 'list.create') {
      risk += 10;
      if (opts.actorType === 'human' || opts.actorType === 'integration') {
        if ((opts.actorRole ?? null) !== 'boss') {
          return { decision: 'DENY', riskScore: 100, reason: 'Only BOSS can create lists (blocks)' };
        }
      }
      continue;
    }

    if (
      op.type === 'list.access.set' ||
      op.type === 'list.member.add' ||
      op.type === 'list.member.update_role' ||
      op.type === 'list.member.remove'
    ) {
      risk += 60;
      if (opts.actorType !== 'human') {
        return { decision: 'DENY', riskScore: 100, reason: 'Only human can manage list sharing (MVP)' };
      }
      if ((opts.actorRole ?? null) !== 'boss' && (opts.actorRole ?? null) !== 'manager') {
        return { decision: 'DENY', riskScore: 100, reason: 'Manager role required to manage list sharing' };
      }
      if ((opts.actorRole ?? null) !== 'boss' || opts.operations.length > 1) requireApproval = true;
      continue;
    }

    // Workspace member management: BOSS/Manager can manage, only BOSS can assign BOSS role
    if (op.type === 'workspace.member.add' || op.type === 'workspace.member.update_role' || op.type === 'workspace.member.remove') {
      risk += 80;
      if (opts.actorType !== 'human') {
        return { decision: 'DENY', riskScore: 100, reason: 'Only human can manage workspace members' };
      }
      if ((opts.actorRole ?? null) !== 'boss' && (opts.actorRole ?? null) !== 'manager') {
        return { decision: 'DENY', riskScore: 100, reason: 'Manager role required to manage workspace members' };
      }
      // Only BOSS can assign BOSS role
      if (op.type === 'workspace.member.add' && op.member.role === 'boss' && (opts.actorRole ?? null) !== 'boss') {
        return { decision: 'DENY', riskScore: 100, reason: 'Only BOSS can assign BOSS role' };
      }
      if (op.type === 'workspace.member.update_role' && op.role === 'boss' && (opts.actorRole ?? null) !== 'boss') {
        return { decision: 'DENY', riskScore: 100, reason: 'Only BOSS can assign BOSS role' };
      }
      // Keep membership changes behind approvals unless performed by the boss as a single-op change.
      if ((opts.actorRole ?? null) !== 'boss' || opts.operations.length > 1) requireApproval = true;
      continue;
    }

    if (op.type === 'task.link.add' || op.type === 'task.link.remove') {
      risk += 5;
      continue;
    }

    if (op.type === 'task.attachment.add' || op.type === 'task.attachment.remove') {
      risk += 10;
      continue;
    }

    if (op.type === 'task.assign') {
      risk += 20;
      if (opts.actorType !== 'human') requireApproval = true;
      else if ((opts.actorRole ?? null) !== 'boss' && (opts.actorRole ?? null) !== 'manager') {
        // Employee assigning others is a higher-risk collaboration action.
        if (op.userId && opts.actorId && op.userId !== opts.actorId) requireApproval = true;
      }
      continue;
    }

    if (op.type === 'task.watcher.add' || op.type === 'task.watcher.remove') {
      risk += 10;
      if (opts.actorType !== 'human') requireApproval = true;
      else if ((opts.actorRole ?? null) !== 'boss' && (opts.actorRole ?? null) !== 'manager') {
        if (opts.actorId && op.userId !== opts.actorId) requireApproval = true;
      }
      continue;
    }

    if (op.type === 'task.comment.add' || op.type === 'task.comment.remove') {
      risk += 10;
      if (opts.actorType !== 'human') requireApproval = true;
      continue;
    }

    if (op.type === 'task.dependency.add' || op.type === 'task.dependency.remove') {
      risk += 20;
      if (opts.actorType !== 'human') requireApproval = true;
      continue;
    }

    if (op.type === 'task.instance.set_status') {
      risk += 5;
      continue;
    }

    if (op.type === 'task.instance.override') {
      risk += 10;
      continue;
    }

    if (op.type === 'task.recurrence.modify_future') {
      risk += 25;
      if (opts.actorType !== 'human') requireApproval = true;
      continue;
    }

    if (op.type === 'timeblock.create' || op.type === 'timeblock.update' || op.type === 'timeblock.move') {
      risk += 15;
      // Timeboxing affects schedules; require explicit human approval for non-human actors in MVP.
      if (opts.actorType !== 'human') requireApproval = true;
      continue;
    }

    if (op.type === 'timeblock.delete') {
      risk += 25;
      if (opts.actorType !== 'human') requireApproval = true;
      continue;
    }

    if (
      op.type === 'reminder.create' ||
      op.type === 'reminder.cancel' ||
      op.type === 'reminder.retry' ||
      op.type === 'notification.ack'
    ) {
      risk += 15;
      if (opts.actorType !== 'human') requireApproval = true;
      continue;
    }

    if (op.type === 'notification_settings.update') {
      risk += 5;
      if (opts.actorType !== 'human') requireApproval = true;
      continue;
    }

    if (op.type === 'user_notification_settings.update') {
      // User updating their own settings is low risk
      risk += 2;
      if (opts.actorType !== 'human') requireApproval = true;
      continue;
    }

    if (op.type === 'device_notification_settings.update') {
      // User updating their own device settings is low risk
      risk += 2;
      if (opts.actorType !== 'human') requireApproval = true;
      continue;
    }

    // Planning preferences
    if (op.type === 'planning_preference.create' || op.type === 'planning_preference.update' || op.type === 'planning_preference.delete') {
      risk += 5;
      if (opts.actorType !== 'human') requireApproval = true;
      continue;
    }

    // Unavailable times
    if (op.type === 'unavailable_time.create' || op.type === 'unavailable_time.update' || op.type === 'unavailable_time.delete') {
      risk += 5;
      if (opts.actorType !== 'human') requireApproval = true;
      continue;
    }

    if (isAlwaysHighRisk(op, opts.actorType)) {
      risk += 50;
      requireApproval = true;
    } else {
      risk += 5;
    }

    // AI agents can create tasks without approval (solo or collaborative)
    if (op.type === 'task.create' && opts.actorType === 'agent') {
      // Lower risk for AI creating tasks - this is core functionality
      risk = Math.max(5, risk - 40);
      // No approval required for AI creating tasks
      if (requireApproval && !isAlwaysHighRisk(op, opts.actorType)) {
        requireApproval = false;
      }
    }

    // AI agents can update task status (flow) without approval
    if (op.type === 'task.update' && opts.actorType === 'agent') {
      const patch = op.patch || {};
      const isStatusOnly = Object.keys(patch).length === 1 && patch.status;
      const isSafeUpdate = Object.keys(patch).every(k =>
        ['status', 'description', 'priority', 'dueAt'].includes(k)
      );
      // Status flow and safe updates don't require approval for AI
      if ((isStatusOnly || isSafeUpdate) && !isAlwaysHighRisk(op, opts.actorType)) {
        risk = Math.max(5, risk - 30);
        requireApproval = false;
      }
    }

    // Scheduling/move updates are low-friction for a human if it's a single-op change.
    // For agents, treat them as higher-risk by default.
    // Note: CalDAV writes use actorType=integration and should be usable without approval for single-item edits.
    if (op.type === 'task.update' && updateTouchesSchedulingOrMove(op)) {
      risk += 15;
      if (opts.actorType === 'agent') requireApproval = true;
    }
  }

  // Batch changes default to approval when they include risky fields.
  if (opts.operations.length > 1) {
    const hasRisky = opts.operations.some((op) => {
      if (isAlwaysHighRisk(op, opts.actorType)) return true;
      if (op.type === 'task.recurrence.modify_future') return true;
      if (op.type === 'timeblock.create' || op.type === 'timeblock.update' || op.type === 'timeblock.move') return true;
      if (op.type === 'timeblock.delete') return true;
      return op.type === 'task.update' ? updateTouchesSchedulingOrMove(op) : false;
    });
    // AI agents can batch create tasks and safe updates without approval
    if (opts.actorType === 'agent' && !hasRisky) {
      // Allow batch operations for AI if no risky ops
      requireApproval = false;
    } else if (hasRisky) {
      return {
        decision: 'REQUIRE_APPROVAL',
        riskScore: Math.min(100, risk + 20),
        reason: 'Batch risky change requires approval'
      };
    }
  }

  if (requireApproval) {
    return {
      decision: 'REQUIRE_APPROVAL',
      riskScore: Math.min(100, risk),
      reason: 'High-risk operation requires approval'
    };
  }

  return { decision: 'ALLOW', riskScore: Math.min(100, risk), reason: 'Low-risk change' };
}
