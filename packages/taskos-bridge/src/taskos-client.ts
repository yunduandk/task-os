import {
  assertAgentApiConfigured,
  assertChangesetApiConfigured
} from "./config.js";
import type {
  ApplyChangesetResponse,
  ChangeSetOperation,
  ProposeChangesetResponse,
  ResolvedTaskOsBridgeConfig
} from "./types.js";

type FetchJsonOptions = {
  method?: "GET" | "POST";
  token: string;
  body?: unknown;
};

export type TaskOsWorkspaceMember = {
  user?: {
    id?: string;
    email?: string;
    displayName?: string;
    feishuOpenId?: string | null;
  };
  role?: string;
  createdAt?: string;
};

export type TaskOsAgentTaskRow = {
  assignmentId?: string;
  assignmentType?: string;
  state?: string;
  agentNotes?: string;
  assignedAt?: string;
  task?: {
    id?: string;
    title?: string;
    description?: string;
    status?: string;
    priority?: number;
    dueAt?: string;
    tags?: string[];
    notifyUserId?: string | null;
    notify_user_id?: string | null;
    assigneeAgentId?: string | null;
    assignee_agent_id?: string | null;
  };
};

export class TaskOsClient {
  constructor(private readonly config: ResolvedTaskOsBridgeConfig) {}

  private async fetchJson<T>(path: string, options: FetchJsonOptions): Promise<T> {
    const response = await fetch(`${this.config.baseUrl}${path}`, {
      method: options.method ?? "GET",
      headers: {
        Authorization: `Bearer ${options.token}`,
        "Content-Type": "application/json"
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body)
    });

    const text = await response.text();
    const parsed = text ? (JSON.parse(text) as unknown) : {};

    if (!response.ok) {
      const message =
        typeof parsed === "object" &&
        parsed !== null &&
        "message" in parsed &&
        typeof (parsed as { message?: unknown }).message === "string"
          ? (parsed as { message: string }).message
          : `Task OS request failed: ${response.status}`;
      throw new Error(message);
    }

    return parsed as T;
  }

  async proposeChangeset(params: {
    idempotencyKey: string;
    operations: ChangeSetOperation[];
    dryRun?: boolean;
    agentRunId?: string;
  }): Promise<ProposeChangesetResponse> {
    assertChangesetApiConfigured(this.config);

    return this.fetchJson<ProposeChangesetResponse>("/changesets:propose", {
      method: "POST",
      token: this.config.apiToken as string,
      body: {
        idempotency_key: params.idempotencyKey,
        operations: params.operations,
        dry_run: params.dryRun ?? false,
        agent_run_id: params.agentRunId
      }
    });
  }

  async applyChangeset(changesetId: string): Promise<ApplyChangesetResponse> {
    assertChangesetApiConfigured(this.config);

    return this.fetchJson<ApplyChangesetResponse>(`/changesets/${encodeURIComponent(changesetId)}/apply`, {
      method: "POST",
      token: this.config.apiToken as string,
      body: {}
    });
  }

  async proposeAndMaybeApply(params: {
    idempotencyKey: string;
    operations: ChangeSetOperation[];
    dryRun?: boolean;
    agentRunId?: string;
    autoApply?: boolean;
  }): Promise<{
    proposed: ProposeChangesetResponse;
    applied?: ApplyChangesetResponse;
    autoApplied: boolean;
  }> {
    const proposed = await this.proposeChangeset(params);
    const decision = proposed.changeset.policyDecision;
    const shouldApply =
      params.dryRun !== true &&
      (params.autoApply ?? this.config.autoApply) &&
      decision === "ALLOW" &&
      typeof proposed.changeset.id === "string";

    if (!shouldApply) {
      return { proposed, autoApplied: false };
    }

    const applied = await this.applyChangeset(proposed.changeset.id);
    return { proposed, applied, autoApplied: true };
  }

  async updateAgentTask(params: {
    taskId: string;
    state: "in_progress" | "waiting_human" | "completed" | "failed";
    notes?: string;
  }): Promise<{ success?: boolean; state?: string }> {
    assertAgentApiConfigured(this.config);

    return this.fetchJson<{ success?: boolean; state?: string }>(
      `/agent/tasks/${encodeURIComponent(params.taskId)}/update`,
      {
        method: "POST",
        token: this.config.agentApiToken as string,
        body: {
          state: params.state,
          notes: params.notes
        }
      }
    );
  }

  async getWorkspaceMembers(): Promise<{ members: TaskOsWorkspaceMember[] }> {
    const token = this.config.apiToken ?? this.config.eventsAuthToken ?? this.config.agentApiToken;
    if (!token) {
      throw new Error("Task OS workspace members request skipped: missing apiToken/eventsAuthToken/agentApiToken");
    }

    return this.fetchJson<{ members: TaskOsWorkspaceMember[] }>("/workspace/members?limit=200", {
      method: "GET",
      token
    });
  }

  async listAgentTasks(state: "pending" | "in_progress", limit = 100): Promise<{ tasks: TaskOsAgentTaskRow[] }> {
    assertAgentApiConfigured(this.config);
    const search = new URLSearchParams({
      state,
      assignment_type: "all",
      limit: String(limit)
    });
    return this.fetchJson<{ tasks: TaskOsAgentTaskRow[] }>(`/agent/tasks?${search.toString()}`, {
      method: "GET",
      token: this.config.agentApiToken as string
    });
  }
}
