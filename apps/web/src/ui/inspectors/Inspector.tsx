import React, { useEffect, useState } from 'react';
import { api } from '../../api/client';

function memberPrimaryName(member: any) {
  return member?.displayName?.trim() || member?.user?.displayName || member?.user?.email || '未命名成员';
}

function userPrimaryName(user: any, members: any[]) {
  const matchedMember = members.find((member) => member?.user?.id === user?.id);
  return matchedMember ? memberPrimaryName(matchedMember) : user?.displayName || user?.email || user?.id || '未命名成员';
}

function formatAuditEventTitle(eventType: string) {
  switch (eventType) {
    case 'task.created':
    case 'task.create':
      return '创建任务';
    case 'task.updated':
    case 'task.update':
      return '更新任务';
    case 'task.deleted':
    case 'task.soft_delete':
      return '删除任务';
    case 'task.restored':
    case 'task.restore':
      return '恢复任务';
    case 'task.assigned':
    case 'task.assign':
      return '更新指派';
    case 'task.watcher.added':
    case 'task.watcher.add':
      return '添加关注人';
    case 'task.watcher.removed':
    case 'task.watcher.remove':
      return '移除关注人';
    case 'task.comment.added':
    case 'task.comment.add':
      return '添加评论';
    case 'task.comment.removed':
    case 'task.comment.remove':
      return '删除评论';
    case 'task.dependency.added':
    case 'task.dependency.add':
      return '添加依赖';
    case 'task.dependency.removed':
    case 'task.dependency.remove':
      return '移除依赖';
    case 'task.link.added':
      return '添加链接';
    case 'task.link.removed':
      return '移除链接';
    case 'task.attachment.added':
      return '添加附件';
    case 'task.attachment.removed':
      return '移除附件';
    default:
      return '任务更新';
  }
}

function formatAuditEventSummary(event: any, members: any[]) {
  const actorMember = members.find((member) => member?.user?.id === event?.actorId);
  const actorName =
    event?.actorType === 'human'
      ? actorMember
        ? memberPrimaryName(actorMember)
        : '成员'
      : event?.actorType === 'agent'
        ? '系统助手'
        : event?.actorType === 'system'
          ? '系统'
          : '外部集成';

  return `${actorName} · ${new Date(event.createdAt).toLocaleString()}`;
}

function renderTaskBody(text: string) {
  return text.split(/\r?\n/).map((line, idx) => {
    const noticeMatch = line.match(/注意(?:事项)?[:：]?/i);
    if (noticeMatch) {
      const rawIndex = line.search(/注意(?:事项)?[:：]?/i);
      const safeIndex = rawIndex >= 0 ? rawIndex : 0;
      const before = line.slice(0, safeIndex);
      const notice = line.slice(safeIndex);
      return (
        <div key={`${idx}-${line}`}>
          {before ? <span>{before}</span> : null}
          <span style={{ color: 'var(--danger)', fontWeight: 600 }}>{notice || '\u00A0'}</span>
        </div>
      );
    }
    return (
      <div
        key={`${idx}-${line}`}
        style={{
          color: undefined,
          fontWeight: undefined
        }}
      >
        {line || '\u00A0'}
      </div>
    );
  });
}

function toZhCollabMessage(error: any, fallback = '操作失败') {
  const code = String(error?.error?.code ?? '').toUpperCase();
  const raw = String(error?.error?.message ?? error?.message ?? '').trim();
  const lower = raw.toLowerCase();

  if (code === 'FORBIDDEN' || lower.includes('no write access to list')) {
    return '当前区块没有相应权限，无法执行此操作';
  }
  if (code === 'UNAUTHORIZED' || lower.includes('unauthorized')) {
    return '登录已失效，请重新登录后再试';
  }
  if (code === 'BAD_REQUEST') {
    return '请求参数无效';
  }
  if (raw) return raw;
  return fallback;
}

function personInitial(name: string) {
  return Array.from(String(name || '?').trim())[0] || '?';
}

function commentAuthorLabel(comment: any, members: any[]) {
  if (comment?.authorActorType === 'human') {
    const matchedMember = members.find((member) => member?.user?.id === comment?.authorActorId);
    return matchedMember ? memberPrimaryName(matchedMember) : `成员 ${String(comment?.authorActorId ?? '').slice(0, 8)}`;
  }
  if (comment?.authorActorType === 'agent') return 'AI 助手';
  if (comment?.authorActorType === 'system') return '系统';
  return `${comment?.authorActorType ?? 'actor'}:${String(comment?.authorActorId ?? '').slice(0, 8)}`;
}

function compactUrlLabel(rawUrl: string) {
  const text = String(rawUrl || '').trim();
  if (!text) return '-';
  try {
    const normalized = /^https?:\/\//i.test(text) ? text : `https://${text}`;
    const url = new URL(normalized);
    return `${url.host}${url.pathname === '/' ? '' : url.pathname}`;
  } catch {
    return text;
  }
}

function normalizeExternalUrl(rawUrl: string) {
  const text = String(rawUrl || '').trim();
  if (!text) return '';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return text;
  return `https://${text}`;
}

export function Inspector({ selected, lists, onTaskUpdated, currentUserId }: { selected: any; lists: any[]; onTaskUpdated?: (task: any) => void; currentUserId?: string | null }) {
  if (!selected) {
    return <div className="inspEmpty" />;
  }

  const isApprovalBundle = (x: any) => Boolean(x?.approval?.id && x?.changeset?.id);
  const isTask = (x: any) =>
    Boolean(
      x?.id &&
        typeof x?.title === 'string' &&
        typeof x?.status === 'string' &&
        typeof x?.version === 'number'
    );
  const isInstance = (x: any) =>
    Boolean(x?.taskId && typeof x?.dueAt === 'string' && typeof x?.status === 'string' && typeof x?.title === 'string');
  const isTimeBlock = (x: any) =>
    Boolean(x?.id && typeof x?.startAt === 'string' && typeof x?.endAt === 'string' && typeof x?.version === 'number' && !('status' in x));

  if (isApprovalBundle(selected)) {
    const a = selected.approval;
    const cs = selected.changeset;
  return (
    <div className="insp">
      <div className="inspHeader">审批</div>
      <div className="muted small">approval_id={a.id}</div>
      <div className="muted small">changeset_id={cs.id}</div>
      <pre className="code">{JSON.stringify(selected, null, 2)}</pre>
    </div>
  );
}

  if (isTask(selected)) {
    return <TaskInspector task={selected} lists={lists} onTaskUpdated={onTaskUpdated} currentUserId={currentUserId} />;
  }

  if (isInstance(selected)) {
    return <InstanceInspector instance={selected} />;
  }

  if (isTimeBlock(selected)) {
    return <TimeBlockInspector block={selected} />;
  }

  return (
    <div className="insp">
      <div className="inspHeader">检查器</div>
      <pre className="code">{JSON.stringify(selected, null, 2)}</pre>
    </div>
  );
}

function TimeBlockInspector(props: { block: any }) {
  async function proposeAndMaybeApply(operations: any[]) {
    const idem = `ui_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    const { changeset } = await api.propose({ idempotency_key: idem, operations });
    if (changeset.policyDecision === 'ALLOW') {
      await api.apply(changeset.id);
      return;
    }
    if (changeset.policyDecision === 'REQUIRE_APPROVAL') {
      throw { error: { message: '需要审批' } };
    }
    throw { error: { message: '被策略拒绝' } };
  }

  return (
    <div className="insp">
      <div className="inspHeader">时间块</div>
      <div className="block">
        <div className="h2">{props.block.title || '（时间块）'}</div>
        <div className="muted small">timeblock_id={props.block.id}</div>
        <div className="muted small">
          {new Date(props.block.startAt).toLocaleString()} {'->'} {new Date(props.block.endAt).toLocaleString()}
        </div>
        {props.block.taskId ? <div className="muted small">task_id={props.block.taskId}</div> : null}
        <div className="muted small">v{props.block.version}</div>
      </div>

      <div className="composer">
        <button
          onClick={() => {
            const start = new Date(props.block.startAt).getTime() + 30 * 60000;
            const end = new Date(props.block.endAt).getTime() + 30 * 60000;
            proposeAndMaybeApply([
              { type: 'timeblock.move', timeblockId: props.block.id, startAt: new Date(start).toISOString(), endAt: new Date(end).toISOString(), expectedVersion: props.block.version }
            ]).catch(() => {});
          }}
        >
          +30m
        </button>
        <button
          className="danger"
          onClick={() => {
            proposeAndMaybeApply([{ type: 'timeblock.delete', timeblockId: props.block.id, expectedVersion: props.block.version }]).catch(() => {});
          }}
        >
          删除
        </button>
      </div>
    </div>
  );
}

function InstanceInspector(props: { instance: any }) {
  const [base, setBase] = useState<any | null>(null);

  useEffect(() => {
    api
      .task(props.instance.taskId)
      .then((r) => setBase(r.task))
      .catch(() => setBase(null));
  }, [props.instance.taskId]);

  async function setStatus(next: 'todo' | 'done' | 'skipped') {
    const idem = `ui_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    const { changeset } = await api.propose({
      idempotency_key: idem,
      operations: [{ type: 'task.instance.set_status', taskId: props.instance.taskId, occurrenceAt: props.instance.dueAt, status: next }]
    });
    if (changeset.policyDecision === 'ALLOW') {
      await api.apply(changeset.id);
    }
  }

  async function renameThisOccurrence() {
    const next = window.prompt('重命名本次实例', props.instance.title);
    if (!next) return;

    const idem = `ui_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    const { changeset } = await api.propose({
      idempotency_key: idem,
      operations: [{ type: 'task.instance.override', taskId: props.instance.taskId, occurrenceAt: props.instance.dueAt, patch: { title: next } }]
    });
    if (changeset.policyDecision === 'ALLOW') {
      await api.apply(changeset.id);
    }
  }

  async function renameFutureOccurrences() {
    const next = window.prompt('重命名后续实例（从本次日期起拆分重复规则）', props.instance.title);
    if (!next) return;

    const idem = `ui_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    const { changeset } = await api.propose({
      idempotency_key: idem,
      operations: [{ type: 'task.recurrence.modify_future', taskId: props.instance.taskId, fromOccurrenceAt: props.instance.dueAt, patch: { title: next } }]
    });
    if (changeset.policyDecision === 'ALLOW') {
      await api.apply(changeset.id);
    }
  }

  return (
    <div className="insp">
      <div className="inspHeader">重复实例</div>
      <div className="block">
        <div className="h2">{props.instance.title}</div>
        <div className="muted small">task_id={props.instance.taskId}</div>
        <div className="muted small">due={new Date(props.instance.dueAt).toLocaleString()}</div>
        <div className="muted small">status={props.instance.status}</div>
      </div>

      <div className="composer">
        <button onClick={() => setStatus(props.instance.status === 'done' ? 'todo' : 'done').catch(() => {})}>
          {props.instance.status === 'done' ? '标记为未完成' : '标记为已完成'}
        </button>
        <button
          className="danger"
          onClick={() => setStatus(props.instance.status === 'skipped' ? 'todo' : 'skipped').catch(() => {})}
        >
          {props.instance.status === 'skipped' ? '取消跳过' : '跳过'}
        </button>
      </div>

      <div className="composer">
        <button onClick={() => renameThisOccurrence().catch(() => {})}>改本次</button>
        <button onClick={() => renameFutureOccurrences().catch(() => {})}>改后续</button>
      </div>

      <div className="block">
        <div className="h2">基础任务</div>
        <pre className="code">{base ? JSON.stringify(base, null, 2) : '...'}</pre>
      </div>
    </div>
  );
}

function TaskInspector(props: { task: any; lists: any[]; onTaskUpdated?: (task: any) => void; currentUserId?: string | null }) {
  const [audit, setAudit] = useState<any[]>([]);
  const [links, setLinks] = useState<any[]>([]);
  const [attachments, setAttachments] = useState<any[]>([]);
  const [members, setMembers] = useState<any[]>([]);
  const [agents, setAgents] = useState<any[]>([]);
  const [watchers, setWatchers] = useState<any[]>([]);
  const [comments, setComments] = useState<any[]>([]);
  const [deps, setDeps] = useState<any | null>(null);
  const [repeat, setRepeat] = useState<string>(() => {
    const r = props.task.rrule as string | null | undefined;
    if (!r) return 'none';
    if (r.startsWith('FREQ=DAILY')) return 'daily';
    if (r.startsWith('FREQ=WEEKLY')) return 'weekly';
    return 'custom';
  });
  const [repeatMsg, setRepeatMsg] = useState<string>('');
  const [reminderMsg, setReminderMsg] = useState<string>('');
  const [linkMsg, setLinkMsg] = useState<string>('');
  const [attachmentMsg, setAttachmentMsg] = useState<string>('');
  const [collabMsg, setCollabMsg] = useState<string>('');
  const [showAssigneeDropdown, setShowAssigneeDropdown] = useState(false);
  const [showWatcherDropdown, setShowWatcherDropdown] = useState(false);
  const [commentMsg, setCommentMsg] = useState<string>('');
  const [depMsg, setDepMsg] = useState<string>('');
  const [availableTasks, setAvailableTasks] = useState<any[]>([]);
  const [showBlockedByDropdown, setShowBlockedByDropdown] = useState(false);
  const [showBlocksDropdown, setShowBlocksDropdown] = useState(false);
  const [showListDropdown, setShowListDropdown] = useState(false);
  const [listMsg, setListMsg] = useState<string>('');
  const currentAssigneeMember = members.find((member) => member?.user?.id === props.task.assigneeUserId);
  const creatorUserId = String(props.task.createdBy ?? props.task.created_by ?? '');
  const canEditTaskDetails = Boolean(props.currentUserId && creatorUserId && String(props.currentUserId) === creatorUserId);
  const [isEditingDetails, setIsEditingDetails] = useState(false);
  const [detailDraft, setDetailDraft] = useState({
    title: String(props.task.title ?? ''),
    description: String(props.task.description ?? '')
  });
  const [detailMsg, setDetailMsg] = useState<string>('');

  useEffect(() => {
    setDetailDraft({
      title: String(props.task.title ?? ''),
      description: String(props.task.description ?? '')
    });
    setIsEditingDetails(false);
    setDetailMsg('');
  }, [props.task.id, props.task.title, props.task.description]);

  useEffect(() => {
    api
      .auditEvents({ resource_type: 'task', resource_id: props.task.id, limit: 50 })
      .then((r) => setAudit(r.audit_events ?? []))
      .catch(() => setAudit([]));
  }, [props.task.id]);

  useEffect(() => {
    api
      .workspaceMembers(200)
      .then((r) => setMembers(r.members ?? []))
      .catch(() => setMembers([]));
  }, []);

  useEffect(() => {
    api
      .agents({ status: 'active' })
      .then((r) => setAgents(r.agents ?? []))
      .catch(() => setAgents([]));
  }, []);

  useEffect(() => {
    api
      .taskLinks(props.task.id, 50)
      .then((r) => setLinks(r.links ?? []))
      .catch(() => setLinks([]));
  }, [props.task.id]);

  useEffect(() => {
    api
      .taskAttachments(props.task.id, 50)
      .then((r) => setAttachments(r.attachments ?? []))
      .catch(() => setAttachments([]));
  }, [props.task.id]);

  async function refreshCollab() {
    try {
      const [w, c, d] = await Promise.all([
        api.taskWatchers(props.task.id),
        api.taskComments(props.task.id, { limit: 50 }),
        api.taskDependencies(props.task.id)
      ]);
      setWatchers(w.watchers ?? []);
      setComments(c.comments ?? []);
      setDeps(d ?? null);
    } catch {
      setWatchers([]);
      setComments([]);
      setDeps(null);
    }
  }

  useEffect(() => {
    refreshCollab().catch(() => {});
  }, [props.task.id]);

  useEffect(() => {
    api
      .tasks({ limit: 200 })
      .then((r) => {
        const allTasks = r.tasks ?? [];
        setAvailableTasks(allTasks.filter((t: any) => t.id !== props.task.id && t.status !== 'canceled' && !t.deletedAt));
      })
      .catch(() => setAvailableTasks([]));
  }, [props.task.id]);

  useEffect(() => {
    const r = props.task.rrule as string | null | undefined;
    if (!r) setRepeat('none');
    else if (r.startsWith('FREQ=DAILY')) setRepeat('daily');
    else if (r.startsWith('FREQ=WEEKLY')) setRepeat('weekly');
    else setRepeat('custom');
  }, [props.task.rrule]);

  async function applyRepeat(next: 'none' | 'daily' | 'weekly') {
    const tzid = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const rrule =
      next === 'none'
        ? null
        : next === 'daily'
          ? 'FREQ=DAILY;INTERVAL=1'
          : `FREQ=WEEKLY;INTERVAL=1;BYDAY=${bydayFromDue(props.task.dueAt, tzid)}`;

    const idem = `ui_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    try {
      const { changeset } = await api.propose({
        idempotency_key: idem,
        operations: [{ type: 'task.update', taskId: props.task.id, expectedVersion: props.task.version, patch: { rrule, rruleTzid: rrule ? tzid : null } }]
      });
      if (changeset.policyDecision === 'ALLOW') {
        await api.apply(changeset.id);
        setRepeatMsg('已应用');
      } else if (changeset.policyDecision === 'REQUIRE_APPROVAL') {
        setRepeatMsg('需要审批');
      } else {
        setRepeatMsg('被拒绝');
      }
    } catch (e: any) {
      setRepeatMsg(e?.error?.message ?? '发生错误');
    }
  }

  async function createReminderAbsoluteIn(minutes: number) {
    const at = new Date(Date.now() + minutes * 60 * 1000).toISOString();
    const idem = `ui_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    try {
      const { changeset } = await api.propose({
        idempotency_key: idem,
        operations: [{ type: 'reminder.create', taskId: props.task.id, kind: 'absolute', remindAt: at }]
      });
      if (changeset.policyDecision === 'ALLOW') {
        await api.apply(changeset.id);
        setReminderMsg('已创建提醒');
      } else if (changeset.policyDecision === 'REQUIRE_APPROVAL') {
        setReminderMsg('需要审批');
      } else {
        setReminderMsg('被拒绝');
      }
    } catch (e: any) {
      setReminderMsg(e?.error?.message ?? '发生错误');
    }
  }

  async function createReminderRelativeDue(offsetMinutes: number) {
    const tzid = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const idem = `ui_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    try {
      const { changeset } = await api.propose({
        idempotency_key: idem,
        operations: [{ type: 'reminder.create', taskId: props.task.id, kind: 'relative_due', offsetMinutes, tzid }]
      });
      if (changeset.policyDecision === 'ALLOW') {
        await api.apply(changeset.id);
        setReminderMsg('已创建提醒');
      } else if (changeset.policyDecision === 'REQUIRE_APPROVAL') {
        setReminderMsg('需要审批');
      } else {
        setReminderMsg('被拒绝');
      }
    } catch (e: any) {
      setReminderMsg(e?.error?.message ?? '发生错误');
    }
  }

  async function addLink() {
    const url = window.prompt('链接 URL');
    if (!url) return;

    const idem = `ui_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    try {
      const { changeset } = await api.propose({
        idempotency_key: idem,
        operations: [{ type: 'task.link.add', taskId: props.task.id, link: { url } }]
      });
      if (changeset.policyDecision === 'ALLOW') {
        await api.apply(changeset.id);
        setLinkMsg('已添加链接');
        const r = await api.taskLinks(props.task.id, 50);
        setLinks(r.links ?? []);
      } else if (changeset.policyDecision === 'REQUIRE_APPROVAL') {
        setLinkMsg('需要审批');
      } else {
        setLinkMsg('被拒绝');
      }
    } catch (e: any) {
      setLinkMsg(e?.error?.message ?? '发生错误');
    }
  }

  async function removeLink(linkId: string) {
    const idem = `ui_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    try {
      const { changeset } = await api.propose({
        idempotency_key: idem,
        operations: [{ type: 'task.link.remove', linkId }]
      });
      if (changeset.policyDecision === 'ALLOW') {
        await api.apply(changeset.id);
        setLinkMsg('已移除链接');
        const r = await api.taskLinks(props.task.id, 50);
        setLinks(r.links ?? []);
      } else if (changeset.policyDecision === 'REQUIRE_APPROVAL') {
        setLinkMsg('需要审批');
      } else {
        setLinkMsg('被拒绝');
      }
    } catch (e: any) {
      setLinkMsg(e?.error?.message ?? '发生错误');
    }
  }

  async function addAttachment() {
    const url = window.prompt('附件 URL');
    if (!url) return;

    const idem = `ui_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    try {
      const { changeset } = await api.propose({
        idempotency_key: idem,
        operations: [
          {
            type: 'task.attachment.add',
            taskId: props.task.id,
            attachment: { url }
          }
        ]
      });
      if (changeset.policyDecision === 'ALLOW') {
        await api.apply(changeset.id);
        setAttachmentMsg('已添加附件');
        const r = await api.taskAttachments(props.task.id, 50);
        setAttachments(r.attachments ?? []);
      } else if (changeset.policyDecision === 'REQUIRE_APPROVAL') {
        setAttachmentMsg('需要审批');
      } else {
        setAttachmentMsg('被拒绝');
      }
    } catch (e: any) {
      setAttachmentMsg(e?.error?.message ?? '发生错误');
    }
  }

  async function removeAttachment(attachmentId: string) {
    const idem = `ui_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    try {
      const { changeset } = await api.propose({
        idempotency_key: idem,
        operations: [{ type: 'task.attachment.remove', attachmentId }]
      });
      if (changeset.policyDecision === 'ALLOW') {
        await api.apply(changeset.id);
        setAttachmentMsg('已移除附件');
        const r = await api.taskAttachments(props.task.id, 50);
        setAttachments(r.attachments ?? []);
      } else if (changeset.policyDecision === 'REQUIRE_APPROVAL') {
        setAttachmentMsg('需要审批');
      } else {
        setAttachmentMsg('被拒绝');
      }
    } catch (e: any) {
      setAttachmentMsg(e?.error?.message ?? '发生错误');
    }
  }

  function findUserId(input: string) {
    const raw = String(input ?? '').trim();
    if (!raw) return null;
    // allow pasting userId directly
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(raw)) return raw;
    const norm = raw.toLowerCase();
    const hit = (members ?? []).find((m: any) => String(m?.user?.email ?? '').toLowerCase() === norm);
    return hit?.user?.id ?? null;
  }

  async function assignTo(userId: string | null) {
    const idem = `ui_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    try {
      const { changeset } = await api.propose({
        idempotency_key: idem,
        operations: [{ type: 'task.assign', taskId: props.task.id, expectedVersion: props.task.version, userId }]
      });
      if (changeset.policyDecision === 'ALLOW') {
        await api.apply(changeset.id);
        setCollabMsg(userId ? '已指派' : '已取消指派');
      } else if (changeset.policyDecision === 'REQUIRE_APPROVAL') {
        setCollabMsg('需要审批');
      } else {
        setCollabMsg('被拒绝');
      }
      await refreshCollab().catch(() => {});
    } catch (e: any) {
      setCollabMsg(toZhCollabMessage(e, '指派失败'));
    }
  }

  async function assignToAgent(agentId: string) {
    const idem = `ui_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    try {
      const { changeset } = await api.propose({
        idempotency_key: idem,
        operations: [{ type: 'task.update', taskId: props.task.id, expectedVersion: props.task.version, patch: { assigneeAgentId: agentId } }]
      });
      if (changeset.policyDecision === 'ALLOW') {
        await api.apply(changeset.id);
        setCollabMsg('已指派给 AI');
      } else if (changeset.policyDecision === 'REQUIRE_APPROVAL') {
        setCollabMsg('需要审批');
      } else {
        setCollabMsg('被拒绝');
      }
      await refreshCollab().catch(() => {});
    } catch (e: any) {
      setCollabMsg(toZhCollabMessage(e, '指派失败'));
    }
  }

  async function addWatcher(userId: string) {
    const idem = `ui_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    try {
      const { changeset } = await api.propose({
        idempotency_key: idem,
        operations: [{ type: 'task.watcher.add', taskId: props.task.id, userId }]
      });
      if (changeset.policyDecision === 'ALLOW') {
        await api.apply(changeset.id);
        setCollabMsg('已添加关注者');
      } else if (changeset.policyDecision === 'REQUIRE_APPROVAL') {
        setCollabMsg('需要审批');
      } else {
        setCollabMsg('被拒绝');
      }
      await refreshCollab().catch(() => {});
    } catch (e: any) {
      setCollabMsg(toZhCollabMessage(e, '添加关注失败'));
    }
  }

  async function removeWatcher(userId: string) {
    const idem = `ui_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    try {
      const { changeset } = await api.propose({
        idempotency_key: idem,
        operations: [{ type: 'task.watcher.remove', taskId: props.task.id, userId }]
      });
      if (changeset.policyDecision === 'ALLOW') {
        await api.apply(changeset.id);
        setCollabMsg('已移除关注者');
      } else if (changeset.policyDecision === 'REQUIRE_APPROVAL') {
        setCollabMsg('需要审批');
      } else {
        setCollabMsg('被拒绝');
      }
      await refreshCollab().catch(() => {});
    } catch (e: any) {
      setCollabMsg(toZhCollabMessage(e, '移除关注失败'));
    }
  }

  async function addComment() {
    const body = window.prompt('评论内容') ?? '';
    const v = body.trim();
    if (!v) return;

    const idem = `ui_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    try {
      const { changeset } = await api.propose({
        idempotency_key: idem,
        operations: [{ type: 'task.comment.add', taskId: props.task.id, body: v }]
      });
      if (changeset.policyDecision === 'ALLOW') {
        await api.apply(changeset.id);
        setCommentMsg('已发送');
      } else if (changeset.policyDecision === 'REQUIRE_APPROVAL') {
        setCommentMsg('需要审批');
      } else {
        setCommentMsg('被拒绝');
      }
      await refreshCollab().catch(() => {});
    } catch (e: any) {
      setCommentMsg(e?.error?.message ?? '发生错误');
    }
  }

  async function removeComment(commentId: string) {
    const idem = `ui_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    try {
      const { changeset } = await api.propose({
        idempotency_key: idem,
        operations: [{ type: 'task.comment.remove', commentId }]
      });
      if (changeset.policyDecision === 'ALLOW') {
        await api.apply(changeset.id);
        setCommentMsg('已删除');
      } else if (changeset.policyDecision === 'REQUIRE_APPROVAL') {
        setCommentMsg('需要审批');
      } else {
        setCommentMsg('被拒绝');
      }
      await refreshCollab().catch(() => {});
    } catch (e: any) {
      setCommentMsg(e?.error?.message ?? '发生错误');
    }
  }

  async function addBlockedBy(blockerId: string) {
    const idem = `ui_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    try {
      const { changeset } = await api.propose({
        idempotency_key: idem,
        operations: [{ type: 'task.dependency.add', blockerTaskId: blockerId, blockedTaskId: props.task.id }]
      });
      if (changeset.policyDecision === 'ALLOW') {
        await api.apply(changeset.id);
        setDepMsg('已添加依赖');
      } else if (changeset.policyDecision === 'REQUIRE_APPROVAL') {
        setDepMsg('需要审批');
      } else {
        setDepMsg('被拒绝');
      }
      await refreshCollab().catch(() => {});
    } catch (e: any) {
      setDepMsg(e?.error?.message ?? '发生错误');
    }
  }

  async function addBlocks(blockedId: string) {
    const idem = `ui_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    try {
      const { changeset } = await api.propose({
        idempotency_key: idem,
        operations: [{ type: 'task.dependency.add', blockerTaskId: props.task.id, blockedTaskId: blockedId }]
      });
      if (changeset.policyDecision === 'ALLOW') {
        await api.apply(changeset.id);
        setDepMsg('已添加依赖');
      } else if (changeset.policyDecision === 'REQUIRE_APPROVAL') {
        setDepMsg('需要审批');
      } else {
        setDepMsg('被拒绝');
      }
      await refreshCollab().catch(() => {});
    } catch (e: any) {
      setDepMsg(e?.error?.message ?? '发生错误');
    }
  }

  async function removeBlockedBy(blockerId: string) {
    const idem = `ui_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    try {
      const { changeset } = await api.propose({
        idempotency_key: idem,
        operations: [{ type: 'task.dependency.remove', blockerTaskId: blockerId, blockedTaskId: props.task.id }]
      });
      if (changeset.policyDecision === 'ALLOW') {
        await api.apply(changeset.id);
        setDepMsg('已移除依赖');
      } else if (changeset.policyDecision === 'REQUIRE_APPROVAL') {
        setDepMsg('需要审批');
      } else {
        setDepMsg('被拒绝');
      }
      await refreshCollab().catch(() => {});
    } catch (e: any) {
      setDepMsg(e?.error?.message ?? '发生错误');
    }
  }

  async function removeBlocks(blockedId: string) {
    const idem = `ui_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    try {
      const { changeset } = await api.propose({
        idempotency_key: idem,
        operations: [{ type: 'task.dependency.remove', blockerTaskId: props.task.id, blockedTaskId: blockedId }]
      });
      if (changeset.policyDecision === 'ALLOW') {
        await api.apply(changeset.id);
        setDepMsg('已移除依赖');
      } else if (changeset.policyDecision === 'REQUIRE_APPROVAL') {
        setDepMsg('需要审批');
      } else {
        setDepMsg('被拒绝');
      }
      await refreshCollab().catch(() => {});
    } catch (e: any) {
      setDepMsg(e?.error?.message ?? '发生错误');
    }
  }

  async function changeList(listId: string | null) {
    const idem = `ui_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    try {
      const { changeset } = await api.propose({
        idempotency_key: idem,
        operations: [{ type: 'task.update', taskId: props.task.id, expectedVersion: props.task.version, patch: { listId } }]
      });
      if (changeset.policyDecision === 'ALLOW') {
        await api.apply(changeset.id);
        setListMsg('已修改区块');
        // 刷新任务数据以获取新版本号
        const refreshed = await api.task(props.task.id);
        if (refreshed?.task && props.onTaskUpdated) {
          props.onTaskUpdated(refreshed.task);
        }
      } else if (changeset.policyDecision === 'REQUIRE_APPROVAL') {
        setListMsg('需要审批');
      } else {
        setListMsg('被拒绝');
      }
    } catch (e: any) {
      setListMsg(e?.error?.message ?? '发生错误');
    }
  }

  async function saveTaskDetails() {
    const nextTitle = detailDraft.title.trim();
    const nextDescription = detailDraft.description.trim();
    if (!nextTitle) {
      setDetailMsg('标题不能为空');
      return;
    }

    const idem = `ui_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    try {
      const { changeset } = await api.propose({
        idempotency_key: idem,
        operations: [
          {
            type: 'task.update',
            taskId: props.task.id,
            expectedVersion: props.task.version,
            patch: {
              title: nextTitle,
              description: nextDescription
            }
          }
        ]
      });
      if (changeset.policyDecision === 'ALLOW') {
        await api.apply(changeset.id);
        setDetailMsg('已保存');
        const refreshed = await api.task(props.task.id);
        if (refreshed?.task && props.onTaskUpdated) {
          props.onTaskUpdated(refreshed.task);
        }
        setIsEditingDetails(false);
      } else if (changeset.policyDecision === 'REQUIRE_APPROVAL') {
        setDetailMsg('需要审批');
      } else {
        setDetailMsg('被拒绝');
      }
    } catch (e: any) {
      setDetailMsg(e?.error?.message ?? '发生错误');
    }
  }

  return (
    <div className="insp">
      <div className="inspHeader">任务</div>

      <div className="block">
        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '12px' }}>
          <div className="h2" style={{ whiteSpace: 'pre-wrap', lineHeight: 1.5, flex: 1, minWidth: 0 }}>
            {isEditingDetails
              ? '编辑任务详情'
              : renderTaskBody(
                  typeof props.task.description === 'string' && props.task.description.trim()
                    ? props.task.description.trim()
                    : props.task.title
                )}
          </div>
          {canEditTaskDetails ? (
            <button
              onClick={() => {
                setIsEditingDetails((v) => !v);
                setDetailMsg('');
              }}
              style={{ whiteSpace: 'nowrap' }}
            >
              {isEditingDetails ? '取消编辑' : '编辑详情'}
            </button>
          ) : null}
        </div>

        {canEditTaskDetails && isEditingDetails ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginTop: '14px' }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <span className="muted small">标题</span>
              <input
                value={detailDraft.title}
                onChange={(e) => setDetailDraft((prev) => ({ ...prev, title: e.target.value }))}
                style={{
                  width: '100%',
                  padding: '10px 12px',
                  border: '1px solid var(--washi-dark)',
                  borderRadius: '10px',
                  background: 'rgba(255,255,255,0.72)'
                }}
              />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <span className="muted small">详情描述</span>
              <textarea
                value={detailDraft.description}
                onChange={(e) => setDetailDraft((prev) => ({ ...prev, description: e.target.value }))}
                rows={8}
                style={{
                  width: '100%',
                  minHeight: '180px',
                  padding: '10px 12px',
                  border: '1px solid var(--washi-dark)',
                  borderRadius: '10px',
                  background: 'rgba(255,255,255,0.72)',
                  resize: 'vertical',
                  lineHeight: 1.5,
                  whiteSpace: 'pre-wrap'
                }}
              />
            </label>
            <div className="composer" style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
              <button onClick={() => saveTaskDetails().catch(() => {})}>保存</button>
              <button
                onClick={() => {
                  setDetailDraft({
                    title: String(props.task.title ?? ''),
                    description: String(props.task.description ?? '')
                  });
                  setIsEditingDetails(false);
                  setDetailMsg('');
                }}
              >
                放弃
              </button>
              <div className="muted small">{detailMsg}</div>
            </div>
          </div>
        ) : null}

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '12px', fontSize: '13px', color: 'var(--ink-faded)' }}>
          <span>状态: {props.task.status}</span>
          <span>版本: v{props.task.version}</span>
          <span>ID: {props.task.id}</span>
          {props.task.dueAt && <span>截止: {new Date(props.task.dueAt).toLocaleString()}</span>}
        </div>
      </div>

      {/* 区块 */}
      <div className="block">
        <div className="h2">区块</div>
        <div className="composer" style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          <div style={{ position: 'relative' }}>
            <button onClick={() => setShowListDropdown(!showListDropdown)}>
              {props.lists.find((l: any) => l.id === props.task.listId)?.name || '未分类'}
            </button>
            {showListDropdown && (
              <div
                style={{
                  position: 'absolute',
                  top: '100%',
                  left: 0,
                  zIndex: 100,
                  background: 'var(--washi)',
                  border: '1px solid var(--washi-dark)',
                  borderRadius: '8px',
                  boxShadow: '0 4px 12px rgba(0,0,0,0.15)',
                  minWidth: '180px',
                  maxHeight: '250px',
                  overflow: 'auto',
                  marginTop: '4px'
                }}
              >
                {/* 未分类选项 */}
                <div
                  className="dropdown-item"
                  style={{
                    padding: '8px 12px',
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px'
                  }}
                  onClick={() => {
                    changeList(null).catch(() => {});
                    setShowListDropdown(false);
                  }}
                >
                  <div style={{ width: '20px', height: '20px', borderRadius: '4px', background: 'var(--ink-ghost)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '10px' }}>?</div>
                  <span>未分类</span>
                </div>
                {/* 区块列表 */}
                {props.lists.filter((l: any) => l.status === 'active' || !l.status).map((list: any) => (
                  <div
                    key={list.id}
                    className="dropdown-item"
                    style={{
                      padding: '8px 12px',
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px'
                    }}
                    onClick={() => {
                      changeList(list.id).catch(() => {});
                      setShowListDropdown(false);
                    }}
                  >
                    <div style={{ width: '20px', height: '20px', borderRadius: '4px', background: 'var(--kochiku)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '10px', color: 'white' }}>
                      {(list.name || '?')[0]}
                    </div>
                    <span>{list.name}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
          <div className="muted small">{listMsg}</div>
        </div>
      </div>

      <div className="block">
        <div className="h2">协作</div>
        <div className="composer" style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          {/* 指派按钮和下拉菜单 */}
          <div style={{ position: 'relative' }}>
            <button onClick={() => setShowAssigneeDropdown(!showAssigneeDropdown)}>指派</button>
            {showAssigneeDropdown && (
              <div
                style={{
                  position: 'absolute',
                  top: '100%',
                  left: 0,
                  zIndex: 100,
                  background: 'var(--washi)',
                  border: '1px solid var(--washi-dark)',
                  borderRadius: '8px',
                  boxShadow: '0 4px 12px rgba(0,0,0,0.15)',
                  minWidth: '180px',
                  maxHeight: '250px',
                  overflow: 'auto',
                  marginTop: '4px'
                }}
              >
                {/* 未指派选项 */}
                <div
                  className="dropdown-item"
                  style={{
                    padding: '8px 12px',
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px'
                  }}
                  onClick={() => {
                    assignTo(null).catch(() => {});
                    setShowAssigneeDropdown(false);
                  }}
                >
                  <div style={{ width: '24px', height: '24px', borderRadius: '50%', background: 'var(--ink-ghost)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '12px' }}>?</div>
                  <span>未指派</span>
                </div>
                {/* 成员列表 */}
                {members.map((m: any) => (
                  <div
                    key={m.user?.id}
                    className="dropdown-item"
                    style={{
                      padding: '8px 12px',
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px'
                    }}
                    onClick={() => {
                      assignTo(m.user?.id).catch(() => {});
                      setShowAssigneeDropdown(false);
                    }}
                    >
                      <div style={{ width: '24px', height: '24px', borderRadius: '50%', background: 'var(--kochiku)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '12px', color: 'white' }}>
                      {(memberPrimaryName(m) || '?')[0]}
                      </div>
                    <span>{memberPrimaryName(m)}</span>
                  </div>
                ))}
                {/* AI Agents */}
                {agents.length > 0 && (
                  <>
                    <div style={{ padding: '4px 12px', fontSize: '11px', color: 'var(--ink-faded)', borderTop: '1px solid var(--washi-dark)', marginTop: '4px' }}>AI Agents</div>
                    {agents.map((agent: any) => (
                      <div
                        key={agent.id}
                        className="dropdown-item"
                        style={{
                          padding: '8px 12px',
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          gap: '8px'
                        }}
                        onClick={() => {
                          assignToAgent(agent.id).catch(() => {});
                          setShowAssigneeDropdown(false);
                        }}
                      >
                        <div style={{ width: '24px', height: '24px', borderRadius: '50%', background: '#667eea', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '10px', color: 'white' }}>AI</div>
                        <span>{agent.name}</span>
                      </div>
                    ))}
                  </>
                )}
              </div>
            )}
          </div>

          {/* 加关注按钮和下拉菜单 */}
          <div style={{ position: 'relative' }}>
            <button onClick={() => setShowWatcherDropdown(!showWatcherDropdown)}>加关注</button>
            {showWatcherDropdown && (
              <div
                style={{
                  position: 'absolute',
                  top: '100%',
                  left: 0,
                  zIndex: 100,
                  background: 'var(--washi)',
                  border: '1px solid var(--washi-dark)',
                  borderRadius: '8px',
                  boxShadow: '0 4px 12px rgba(0,0,0,0.15)',
                  minWidth: '180px',
                  maxHeight: '250px',
                  overflow: 'auto',
                  marginTop: '4px'
                }}
              >
                {/* 当前关注者 */}
                {watchers.length > 0 && (
                  <>
                    <div style={{ padding: '4px 12px', fontSize: '11px', color: 'var(--ink-faded)' }}>已关注</div>
                    {watchers.map((w: any) => (
                      <div
                        key={w.user?.id}
                        style={{
                          padding: '8px 12px',
                          display: 'flex',
                          alignItems: 'center',
                          gap: '8px',
                          opacity: 0.5
                        }}
                      >
                        <div style={{ width: '24px', height: '24px', borderRadius: '50%', background: 'var(--kochiku)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '12px', color: 'white' }}>
                          {(userPrimaryName(w.user, members) || '?')[0]}
                        </div>
                        <span>{userPrimaryName(w.user, members)}</span>
                        <span style={{ marginLeft: 'auto', fontSize: '11px' }}>✓</span>
                      </div>
                    ))}
                    <div style={{ borderTop: '1px solid var(--washi-dark)', margin: '4px 0' }} />
                  </>
                )}
                {/* 可添加的成员 */}
                <div style={{ padding: '4px 12px', fontSize: '11px', color: 'var(--ink-faded)' }}>选择成员</div>
                {members
                  .filter((m: any) => !watchers.some((w: any) => w.user?.id === m.user?.id))
                  .map((m: any) => (
                    <div
                      key={m.user?.id}
                      className="dropdown-item"
                      style={{
                        padding: '8px 12px',
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '8px'
                      }}
                      onClick={() => {
                        addWatcher(m.user?.id).catch(() => {});
                        setShowWatcherDropdown(false);
                      }}
                      >
                        <div style={{ width: '24px', height: '24px', borderRadius: '50%', background: 'var(--kochiku)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '12px', color: 'white' }}>
                        {(memberPrimaryName(m) || '?')[0]}
                        </div>
                      <span>{memberPrimaryName(m)}</span>
                    </div>
                  ))}
                {members.filter((m: any) => !watchers.some((w: any) => w.user?.id === m.user?.id)).length === 0 && (
                  <div style={{ padding: '8px 12px', color: 'var(--ink-faded)', fontSize: '12px' }}>没有可添加的成员</div>
                )}
              </div>
            )}
          </div>
          <div className="muted small">{collabMsg}</div>
        </div>
        {props.task.assigneeUserId && currentAssigneeMember ? (
          <div className="collabSection">
            <div className="muted small">当前指派</div>
            <div className="peopleChips">
              <div className="personChip personChipStatic">
                <div className="personAvatar">{personInitial(memberPrimaryName(currentAssigneeMember))}</div>
                <div className="personBody">
                  <div className="personName">{memberPrimaryName(currentAssigneeMember)}</div>
                  <div className="personMeta">{currentAssigneeMember.user?.email ?? '已指派成员'}</div>
                </div>
              </div>
            </div>
          </div>
        ) : null}
        <div className="collabSection">
          <div className="muted small">关注人</div>
          <div className="peopleChips">
            {watchers.map((w) => {
              const name = userPrimaryName(w.user, members);
              return (
                <div key={w.user?.id ?? w.userId ?? Math.random()} className="personChip">
                  <div className="personAvatar">{personInitial(name)}</div>
                  <div className="personBody">
                    <div className="personName">{name}</div>
                    <div className="personMeta">{w.user?.email ?? '已关注成员'}</div>
                  </div>
                  <button className="personRemove" onClick={() => removeWatcher(w.user?.id ?? w.userId).catch(() => {})}>
                    移除
                  </button>
                </div>
              );
            })}
            {watchers.length === 0 ? <div className="empty">暂无关注者</div> : null}
          </div>
        </div>
      </div>

      <div className="block">
        <div className="h2">评论</div>
        <div className="composer">
          <button onClick={() => addComment().catch(() => {})}>添加评论</button>
          <div className="muted small">{commentMsg}</div>
        </div>
        <div className="commentCards">
          {comments.map((c) => {
            const authorLabel = commentAuthorLabel(c, members);
            return (
              <div key={c.id} className="commentCard">
                <div className="commentCardTop">
                  <div className="personAvatar">{personInitial(authorLabel)}</div>
                  <div className="personBody">
                    <div className="personName">{authorLabel}</div>
                    <div className="personMeta">{new Date(c.createdAt).toLocaleString()}</div>
                  </div>
                  <button className="personRemove" onClick={() => removeComment(c.id).catch(() => {})}>
                    删除
                  </button>
                </div>
                <div className="commentBody">{String(c.body ?? '').trim() || '-'}</div>
              </div>
            );
          })}
          {comments.length === 0 ? <div className="empty">暂无评论</div> : null}
        </div>
      </div>

      <div className="block">
        <div className="h2">依赖</div>
        <div className="composer" style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          {/* 被阻塞下拉菜单 */}
          <div style={{ position: 'relative' }}>
            <button onClick={() => setShowBlockedByDropdown(!showBlockedByDropdown)}>+ 被阻塞</button>
            {showBlockedByDropdown && (
              <div
                style={{
                  position: 'absolute',
                  top: '100%',
                  left: 0,
                  zIndex: 100,
                  background: 'var(--washi)',
                  border: '1px solid var(--washi-dark)',
                  borderRadius: '8px',
                  boxShadow: '0 4px 12px rgba(0,0,0,0.15)',
                  minWidth: '220px',
                  maxHeight: '280px',
                  overflow: 'auto',
                  marginTop: '4px'
                }}
              >
                <div style={{ padding: '4px 12px', fontSize: '11px', color: 'var(--ink-faded)' }}>选择前置任务</div>
                {availableTasks
                  .filter((t: any) => !deps?.blocked_by?.some((b: any) => b.id === t.id))
                  .map((t: any) => (
                    <div
                      key={t.id}
                      className="dropdown-item"
                      style={{
                        padding: '8px 12px',
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '8px',
                        borderBottom: '1px solid var(--washi-dark)'
                      }}
                      onClick={() => {
                        addBlockedBy(t.id).catch(() => {});
                        setShowBlockedByDropdown(false);
                      }}
                    >
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontSize: '13px', whiteSpace: 'normal', overflow: 'visible', textOverflow: 'clip', overflowWrap: 'anywhere', wordBreak: 'break-word', lineHeight: 1.45 }}>{t.title}</div>
                        <div style={{ fontSize: '11px', color: 'var(--ink-faded)' }}>{t.status}</div>
                      </div>
                    </div>
                  ))}
                {availableTasks.filter((t: any) => !deps?.blocked_by?.some((b: any) => b.id === t.id)).length === 0 && (
                  <div style={{ padding: '8px 12px', color: 'var(--ink-faded)', fontSize: '12px' }}>没有可添加的任务</div>
                )}
              </div>
            )}
          </div>

          {/* 阻塞他下拉菜单 */}
          <div style={{ position: 'relative' }}>
            <button onClick={() => setShowBlocksDropdown(!showBlocksDropdown)}>+ 阻塞他</button>
            {showBlocksDropdown && (
              <div
                style={{
                  position: 'absolute',
                  top: '100%',
                  left: 0,
                  zIndex: 100,
                  background: 'var(--washi)',
                  border: '1px solid var(--washi-dark)',
                  borderRadius: '8px',
                  boxShadow: '0 4px 12px rgba(0,0,0,0.15)',
                  minWidth: '220px',
                  maxHeight: '280px',
                  overflow: 'auto',
                  marginTop: '4px'
                }}
              >
                <div style={{ padding: '4px 12px', fontSize: '11px', color: 'var(--ink-faded)' }}>选择后续任务</div>
                {availableTasks
                  .filter((t: any) => !deps?.blocks?.some((b: any) => b.id === t.id))
                  .map((t: any) => (
                    <div
                      key={t.id}
                      className="dropdown-item"
                      style={{
                        padding: '8px 12px',
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '8px',
                        borderBottom: '1px solid var(--washi-dark)'
                      }}
                      onClick={() => {
                        addBlocks(t.id).catch(() => {});
                        setShowBlocksDropdown(false);
                      }}
                    >
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontSize: '13px', whiteSpace: 'normal', overflow: 'visible', textOverflow: 'clip', overflowWrap: 'anywhere', wordBreak: 'break-word', lineHeight: 1.45 }}>{t.title}</div>
                        <div style={{ fontSize: '11px', color: 'var(--ink-faded)' }}>{t.status}</div>
                      </div>
                    </div>
                  ))}
                {availableTasks.filter((t: any) => !deps?.blocks?.some((b: any) => b.id === t.id)).length === 0 && (
                  <div style={{ padding: '8px 12px', color: 'var(--ink-faded)', fontSize: '12px' }}>没有可添加的任务</div>
                )}
              </div>
            )}
          </div>
          <div className="muted small">{depMsg}</div>
        </div>
        <div className="table">
          {(deps?.blocked_by ?? []).map((t: any) => (
            <div key={`bb_${t.id}`} className="row agentRow">
              <div className="title">{t.title}</div>
              <div className="meta">{t.status}</div>
              <button className="danger" onClick={() => removeBlockedBy(t.id).catch(() => {})}>
                移除
              </button>
              <div />
            </div>
          ))}
          {(deps?.blocks ?? []).map((t: any) => (
            <div key={`b_${t.id}`} className="row agentRow">
              <div className="title">{t.title}</div>
              <div className="meta">{t.status}</div>
              <button className="danger" onClick={() => removeBlocks(t.id).catch(() => {})}>
                移除
              </button>
              <div />
            </div>
          ))}
          {!deps ? <div className="empty">暂无依赖</div> : null}
        </div>
      </div>

      <div className="block">
        <div className="h2">活动</div>
        <div className="block" style={{ gap: '8px' }}>
          {audit.map((e) => (
            <div
              key={e.id}
              style={{
                border: '1px solid var(--washi-dark)',
                borderRadius: '14px',
                padding: '12px 14px',
                background: 'rgba(255, 255, 255, 0.42)',
                display: 'flex',
                flexDirection: 'column',
                gap: '4px'
              }}
            >
              <div style={{ fontSize: '14px', fontWeight: 600, lineHeight: 1.5 }}>{formatAuditEventTitle(e.eventType)}</div>
              <div style={{ fontSize: '12px', color: 'var(--ink-faded)', lineHeight: 1.5 }}>
                {formatAuditEventSummary(e, members)}
              </div>
            </div>
          ))}
          {audit.length === 0 ? <div className="empty">暂无活动记录</div> : null}
        </div>
      </div>

      <div className="block">
        <div className="h2">重复</div>
        <div className="composer">
          <select
            value={repeat}
            onChange={(e) => {
              const v = e.target.value as any;
              setRepeat(v);
              if (v === 'none' || v === 'daily' || v === 'weekly') {
                applyRepeat(v).catch(() => {});
              }
            }}
          >
            <option value="none">None</option>
            <option value="daily">Daily</option>
            <option value="weekly">Weekly</option>
            <option value="custom" disabled>
              Custom (not editable)
            </option>
          </select>
          <div className="muted small">{repeatMsg}</div>
        </div>
        <div className="muted small">提示：重复任务的实例会显示在 今天/明天/未来 视图中。</div>
      </div>

      <div className="block">
        <div className="h2">提醒</div>
        <div className="composer">
          <button onClick={() => createReminderAbsoluteIn(1).catch(() => {})}>1分钟后</button>
          <button onClick={() => createReminderAbsoluteIn(10).catch(() => {})}>10分钟后</button>
          <button onClick={() => createReminderRelativeDue(30).catch(() => {})}>截止前30分钟</button>
        </div>
        <div className="muted small">{reminderMsg}</div>
      </div>

      <div className="block">
        <div className="h2">链接</div>
        <div className="composer">
          <button onClick={() => addLink().catch(() => {})}>添加链接</button>
          <div className="muted small">{linkMsg}</div>
        </div>
        <div className="commentCards">
          {links.map((l) => (
            <div key={l.id} className="commentCard">
              <div className="commentCardTop">
                <div className="personAvatar">链</div>
                <div className="personBody">
                  <div className="personName">{l.title || compactUrlLabel(l.url)}</div>
                  <div className="personMeta">{compactUrlLabel(l.url)}</div>
                </div>
                <button className="personAction" onClick={() => window.open(normalizeExternalUrl(String(l.url ?? '')), '_blank', 'noopener,noreferrer')}>
                  打开
                </button>
                <button className="personRemove" onClick={() => removeLink(l.id).catch(() => {})}>
                  移除
                </button>
              </div>
            </div>
          ))}
          {links.length === 0 ? <div className="empty">暂无链接</div> : null}
        </div>
      </div>

      <div className="block">
        <div className="h2">附件</div>
        <div className="composer">
          <button onClick={() => addAttachment().catch(() => {})}>添加附件</button>
          <div className="muted small">{attachmentMsg}</div>
        </div>
        <div className="commentCards">
          {attachments.map((a) => (
            <div key={a.id} className="commentCard">
              <div className="commentCardTop">
                <div className="personAvatar">附</div>
                <div className="personBody">
                  <div className="personName">{a.title || compactUrlLabel(a.url)}</div>
                  <div className="personMeta">{compactUrlLabel(a.url)}</div>
                </div>
                <button
                  className="personAction"
                  onClick={async () => {
                    try {
                      if (String(a.url ?? '').startsWith('s3://')) {
                        const out = await api.taskAttachmentDownloadUrl(a.id);
                        window.open(out.url, '_blank', 'noopener,noreferrer');
                      } else {
                        window.open(normalizeExternalUrl(String(a.url ?? '')), '_blank', 'noopener,noreferrer');
                      }
                    } catch {
                      // ignore
                    }
                  }}
                >
                  打开
                </button>
                <button className="personRemove" onClick={() => removeAttachment(a.id).catch(() => {})}>
                  移除
                </button>
              </div>
            </div>
          ))}
          {attachments.length === 0 ? <div className="empty">暂无附件</div> : null}
        </div>
      </div>

    </div>
  );
}

function bydayFromDue(dueAt: string | null | undefined, tzid: string): string {
  if (!dueAt) return 'MO';
  const d = new Date(dueAt);
  const w = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: tzid }).format(d);
  const m: Record<string, string> = { Mon: 'MO', Tue: 'TU', Wed: 'WE', Thu: 'TH', Fri: 'FR', Sat: 'SA', Sun: 'SU' };
  return m[w] ?? 'MO';
}
