type TaskOsHookPayload = {
  eventType?: string;
  data?: {
    task_id?: string;
    taskId?: string;
    task?: {
      id?: string;
      title?: string;
      description?: string;
      priority?: number;
      status?: string;
    };
    assignee_user_id?: string;
  };
};

export default function transform(payload: TaskOsHookPayload) {
  const taskId = payload.data?.task_id ?? payload.data?.taskId ?? payload.data?.task?.id;
  const title = payload.data?.task?.title ?? "TaskOS assignment";
  const description = payload.data?.task?.description ?? "";
  const priority = payload.data?.task?.priority;
  const status = payload.data?.task?.status;

  return {
    action: "agent",
    name: "TaskOS",
    message: [
      `You have a new Task OS assignment.`,
      `TaskId: ${taskId ?? "unknown"}`,
      `Title: ${title}`,
      description ? `Description: ${description}` : "",
      typeof priority === "number" ? `Priority: ${priority}` : "",
      status ? `Status: ${status}` : ""
    ]
      .filter(Boolean)
      .join("\n"),
    sessionKey: taskId ? `taskos:assignment:${taskId}` : "taskos:assignment:unknown",
    wakeMode: "now",
    deliver: false
  };
}
