export type TaskOsBridgeConfig = {
  baseUrl?: string;
  apiToken?: string;
  agentApiToken?: string;
  autoApply?: boolean;
  defaultListId?: string;
  sessionPrefix?: string;
  syncAgentOutcome?: boolean;
  inboundPath?: string;
  inboundToken?: string;
  inboundSignatureSecret?: string;
  inboundSignatureMaxSkewSeconds?: number;
  inboundMaxBodyBytes?: number;
  inboundDedupeTtlSeconds?: number;
  eventsBridgeEnabled?: boolean;
  bridgeTaskCreated?: boolean;
  eventsHeartbeatSeconds?: number;
  eventsStartCursor?: number;
  eventsAuthToken?: string;
  openclawAgentHookUrl?: string;
  openclawAgentHookToken?: string;
  openclawAgentName?: string;
  defaultAgentId?: string;
  acceptEventTypes?: string[];
  deliverAgentReply?: boolean;
  deliverChannel?: string;
  deliverTo?: string;
  agentProvider?: string;
  agentModel?: string;
  compatibleToolSchemaProviders?: string[];
  compatibleToolSchemaModelHints?: string[];
  enforceToolSchemaPreflight?: boolean;
  agentThinking?: string;
  agentTimeoutSeconds?: number;
  syncAssignmentDispatchState?: boolean;
  dispatchUnassignedEvents?: boolean;
};

export type ResolvedTaskOsBridgeConfig = {
  baseUrl: string;
  apiToken?: string;
  agentApiToken?: string;
  autoApply: boolean;
  defaultListId?: string;
  sessionPrefix: string;
  syncAgentOutcome: boolean;
  inboundPath: string;
  inboundToken?: string;
  inboundSignatureSecret?: string;
  inboundSignatureMaxSkewSeconds: number;
  inboundMaxBodyBytes: number;
  inboundDedupeTtlSeconds: number;
  eventsBridgeEnabled: boolean;
  bridgeTaskCreated: boolean;
  eventsHeartbeatSeconds: number;
  eventsStartCursor: number;
  eventsAuthToken?: string;
  openclawAgentHookUrl: string;
  openclawAgentHookToken?: string;
  openclawAgentName: string;
  defaultAgentId?: string;
  acceptEventTypes: string[];
  deliverAgentReply: boolean;
  deliverChannel?: string;
  deliverTo?: string;
  agentProvider?: string;
  agentModel?: string;
  compatibleToolSchemaProviders: string[];
  compatibleToolSchemaModelHints: string[];
  enforceToolSchemaPreflight: boolean;
  agentThinking?: string;
  agentTimeoutSeconds?: number;
  syncAssignmentDispatchState: boolean;
  dispatchUnassignedEvents: boolean;
};

export type TaskCreateOperation = {
  type: "task.create";
  task: {
    listId?: string | null;
    title: string;
    description?: string;
    status?: "todo" | "doing" | "done" | "canceled" | "draft";
    priority?: number;
    dueAt?: string | null;
    tags?: string[];
    notifyUserId?: string | "me" | null;
    sourceRef?: string;
    agentAssignment?: {
      agentId: string;
      assignmentType: "solo" | "collaborative";
    };
  };
};

export type TaskUpdateOperation = {
  type: "task.update";
  taskId: string;
  expectedVersion?: number;
  patch: {
    listId?: string | null;
    title?: string;
    description?: string;
    status?: "todo" | "doing" | "done" | "canceled" | "draft";
    priority?: number;
    dueAt?: string | null;
    tags?: string[];
    notifyUserId?: string | "me" | null;
    assigneeAgentId?: string | null;
  };
};

export type ChangeSetOperation = TaskCreateOperation | TaskUpdateOperation;

export type TaskOsChangeset = {
  id: string;
  status?: string;
  policyDecision?: "ALLOW" | "REQUIRE_APPROVAL" | "DENY" | string;
  policyReason?: string | null;
};

export type ProposeChangesetResponse = {
  changeset: TaskOsChangeset;
};

export type ApplyChangesetResponse = {
  changeset: TaskOsChangeset;
  applied?: boolean;
};
