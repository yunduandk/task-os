# TaskOS AI Agent 通信协议

## 概述

TaskOS 为 AI Agent 提供了多种通信方式，支持实时推送和主动拉取两种模式。

## 通信方式对比

| 方式 | 延迟 | 复杂度 | 适用场景 |
|------|------|--------|----------|
| **Webhook** | 实时 | 中等 | Agent 有公网地址，需要即时响应 |
| **SSE 流** | 实时 | 低 | 需要持续监听，Agent 在浏览器环境 |
| **轮询** | 30s+ | 低 | Agent 在受限环境，简单实现 |

---

## 1. Webhook 推送模式

### 配置 Webhook

创建 Agent 时指定 webhook URL：

```bash
curl -X POST http://localhost:8787/agents \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "文档助手",
    "description": "自动整理文档",
    "config": {
      "webhook": {
        "url": "https://your-server.com/webhook",
        "events": ["task.assigned", "task.updated"],
        "retryPolicy": {
          "maxRetries": 3,
          "backoffMs": 1000
        }
      }
    }
  }'
```

### Webhook 签名验证

TaskOS 使用 HMAC-SHA256 签名验证 webhook 来源：

```javascript
const crypto = require('crypto');

function verifySignature(body, signature, secret) {
  const expected = crypto
    .createHmac('sha256', secret)
    .update(body)
    .digest('hex');
  return signature === `sha256=${expected}`;
}
```

### Webhook 事件格式

**task.assigned** - 新任务分配
```json
{
  "event": "task.assigned",
  "timestamp": "2024-01-15T10:30:00Z",
  "workspaceId": "ws-xxx",
  "data": {
    "taskId": "task-xxx",
    "task": {
      "title": "整理周报",
      "description": "汇总本周工作进展",
      "priority": 2,
      "dueAt": "2024-01-16T18:00:00Z",
      "status": "todo"
    },
    "assignment": {
      "type": "solo",
      "assignedAt": "2024-01-15T10:30:00Z"
    }
  }
}
```

---

## 2. Agent 专用 API

### 获取 Agent 身份

```bash
GET /agent/me
Authorization: Bearer AGENT_API_KEY

Response:
{
  "agent": {
    "id": "agent-xxx",
    "name": "文档助手",
    "capabilities": ["task_creation", "task_update"],
    "workspaceId": "ws-xxx"
  }
}
```

### 获取分配的任务

```bash
GET /agent/tasks?state=pending&assignment_type=solo
Authorization: Bearer AGENT_API_KEY

Response:
{
  "tasks": [
    {
      "assignmentId": "assign-xxx",
      "assignmentType": "solo",
      "state": "pending",
      "agentNotes": "",
      "humanFeedback": "",
      "assignedAt": "2024-01-15T10:30:00Z",
      "task": {
        "id": "task-xxx",
        "title": "整理周报",
        "status": "todo"
      }
    }
  ]
}
```

### 接受任务

```bash
POST /agent/tasks/:taskId/accept
Authorization: Bearer AGENT_API_KEY

Response:
{ "success": true, "state": "in_progress" }
```

### 更新任务进度

```bash
POST /agent/tasks/:taskId/update
Authorization: Bearer AGENT_API_KEY
Content-Type: application/json

{
  "notes": "正在分析文档...",
  "state": "in_progress"  // 或 "completed", "failed", "waiting_human"
}
```

### 提交人工审核

```bash
POST /agent/tasks/:taskId/feedback
Authorization: Bearer AGENT_API_KEY
Content-Type: application/json

{
  "message": "已完成初稿，请审核是否需要调整",
  "requestChanges": true  // 设为 true 会标记为 waiting_human
}
```

---

## 3. SSE 实时流

连接事件流接收实时任务通知：

```javascript
const eventSource = new EventSource(
  'http://localhost:8787/events?token=AGENT_API_KEY&types=task.created,task.updated'
);

eventSource.addEventListener('task.created', (e) => {
  const data = JSON.parse(e.data);
  console.log('New task:', data);
});

eventSource.addEventListener('task.updated', (e) => {
  const data = JSON.parse(e.data);
  console.log('Task updated:', data);
});
```

---

## 4. 完整示例：Node.js Agent

```javascript
const { TaskOSAgent } = require('./agent-sdk');

const agent = new TaskOSAgent({
  apiKey: process.env.TASKOS_AGENT_API_KEY,
  baseUrl: 'http://localhost:8787',

  onTaskAssigned: async (assignment) => {
    console.log('新任务:', assignment.task.title);

    // 1. 接受任务
    await agent.acceptTask(assignment.task.id);

    // 2. 处理任务 (你的 AI 逻辑)
    await agent.updateTask(assignment.task.id, {
      state: 'in_progress',
      notes: 'AI 处理中...'
    });

    // 模拟 AI 处理
    const result = await processWithAI(assignment.task);

    // 3. 完成任务
    await agent.completeTask(assignment.task.id, result);
  }
});

// 连接并启动
await agent.connect();
agent.startRealtimeStream(); // 或 agent.startPolling()
```

---

## 5. 权限说明

AI Agent 的 API Key 具有以下权限：

| 操作 | 是否允许 | 备注 |
|------|----------|------|
| 创建任务 | ✅ | 自动批准 |
| 更新任务状态 | ✅ | 自动批准 |
| 更新任务字段 | ✅ | 自动批准 |
| 软删除任务 | ❌ | 需要人工审批 |
| 硬删除任务 | ❌ | 禁止 |
| 管理其他 Agent | ❌ | 禁止 |

---

## 6. 快速开始

### 方式一：使用 Webhook (推荐)

1. 启动示例 webhook 服务器：
```bash
cd examples
npm install
WEBHOOK_SECRET=mysecret node agent-webhook-server.js
```

2. 创建 Agent 并配置 webhook：
```bash
curl -X POST http://localhost:8787/agents \
  -H "Authorization: Bearer USER_TOKEN" \
  -d '{
    "name": "我的AI助手",
    "config": {
      "webhook": {
        "url": "http://your-server:3000/webhook",
        "secret": "mysecret"
      }
    }
  }'
```

3. 指派任务给 Agent，webhook 会自动触发

### 方式二：使用 SDK

```bash
npm install taskos-agent-sdk
```

```javascript
const { TaskOSAgent } = require('taskos-agent-sdk');

const agent = new TaskOSAgent({
  apiKey: 'your-api-key'
});

await agent.connect();
const tasks = await agent.getTasks({ state: 'pending' });
```

---

## 7. 故障排查

### Webhook 未收到

1. 检查 webhook URL 是否可从外网访问
2. 检查 Agent 状态是否为 active
3. 查看系统日志中的 webhook 发送记录

### API 返回 403

1. 检查 API Key 是否正确
2. 检查 Agent 是否被暂停或归档

### 任务状态不更新

1. 确认任务已分配给该 Agent
2. 检查操作是否需要审批（删除等高风险操作）
