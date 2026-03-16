# Task OS CLI

这套 CLI 把 Task OS 的两类状态拆开了：

- `task.status`：任务自身状态，只能是 `todo | doing | done | canceled | draft`
- `agent-task.state`：agent 执行状态，只能是 `pending | in_progress | waiting_human | completed | failed`

## 为什么没有直接的 `blocked` 状态

`blocked` 在 Task OS 里不是直接写到 `task.status` 的字段。
它是由依赖关系推导出来的：

- `task.dependency.add`
  - 表示 `blockedTaskId` 这条任务被 `blockerTaskId` 挡住
- `task.dependency.remove`
  - 表示解除阻塞

所以命令上要用：

- `task block`
- `task unblock`
- 或 `task mark --as blocked|unblocked --by <BLOCKER_TASK_ID>`

## 任务字段因子说明

创建和更新任务时，核心因子如下：

- `title`
  - 必填，任务标题
- `description`
  - 任务说明
- `listId`
  - 所属列表；可设为 `null`
- `status`
  - `todo | doing | done | canceled | draft`
- `priority`
  - 服务端实际存整数
  - CLI 支持整数，也支持别名：`none=0 low=1 medium=2 high=3 urgent=4`
- `tags`
  - 字符串数组
- `startAt`
  - 开始时间，RFC3339
- `dueAt`
  - 截止时间，RFC3339
- `estimatedMinutes`
  - 预计时长，整数分钟
- `sourceType`
  - `human | agent | integration | system`
- `sourceRef`
  - 来源标识，例如 `cli.manual`, `openclaw.taskos-bridge`
- `rrule`
  - 周期规则，例如 `FREQ=DAILY;INTERVAL=1`
- `rruleTzid`
  - 周期规则时区，例如 `Asia/Shanghai`
- `parentTaskId`
  - 父任务 ID
- `agentAssignment`
  - 创建时直接分配给 agent
  - `agentId`
  - `assignmentType`: `solo | collaborative`

## 状态流转建议

### 任务状态

- `todo`
  - 待开始
- `doing`
  - 进行中
- `done`
  - 已完成
- `canceled`
  - 已取消
- `draft`
  - 草稿

推荐流转：

- 普通任务：`todo -> doing -> done`
- 放弃执行：`todo|doing -> canceled`
- 未正式发布：`draft -> todo`

### Agent 执行状态

- `pending`
  - 已分配，agent 尚未接手
- `in_progress`
  - agent 已开始执行
- `waiting_human`
  - 需要人工确认、补充权限或补资料
- `completed`
  - agent 执行完成
- `failed`
  - agent 执行失败

推荐流转：

- 标准执行：`pending -> in_progress -> completed`
- 人工介入：`pending|in_progress -> waiting_human -> in_progress -> completed`
- 执行失败：`pending|in_progress -> failed`

## 命令示例

### 1. 创建任务

```bash
pnpm taskos task create \
  --title "告诉王牧之，该吃饭了" \
  --description "通过飞书提醒他吃饭" \
  --priority high \
  --status todo \
  --due-at 2026-03-09T18:30:00+08:00 \
  --tag 飞书 \
  --tag 提醒 \
  --source-type integration \
  --source-ref cli.manual
```

### 2. 创建时直接分配给 agent

```bash
pnpm taskos task create \
  --title "告诉王牧之，该下班了" \
  --agent-id f39d034d-f69f-4f66-a67a-84d52add6fd1 \
  --assignment-type solo
```

### 3. 把任务标成进行中

```bash
pnpm taskos task mark --id <TASK_ID> --as in_progress
```

等价于：

```bash
pnpm taskos task status --id <TASK_ID> --to doing
```

### 4. 把任务标成已完成

```bash
pnpm taskos task mark --id <TASK_ID> --as completed
```

等价于：

```bash
pnpm taskos task status --id <TASK_ID> --to done
```

### 5. 把任务标成已阻塞

```bash
pnpm taskos task mark --id <BLOCKED_TASK_ID> --as blocked --by <BLOCKER_TASK_ID>
```

等价于：

```bash
pnpm taskos task block --id <BLOCKED_TASK_ID> --by <BLOCKER_TASK_ID>
```

### 6. 解除阻塞

```bash
pnpm taskos task unblock --id <BLOCKED_TASK_ID> --by <BLOCKER_TASK_ID>
```

### 7. 更新任务字段

```bash
pnpm taskos task update \
  --id <TASK_ID> \
  --title "告诉王牧之，该吃晚饭了" \
  --priority urgent \
  --due-at 2026-03-09T18:45:00+08:00 \
  --estimate 10 \
  --tags 飞书,提醒,晚饭
```

### 8. 分配给 agent

```bash
pnpm taskos task assign-agent --id <TASK_ID> --agent-id f39d034d-f69f-4f66-a67a-84d52add6fd1
```

### 9. 取消 agent 分配

```bash
pnpm taskos task unassign-agent --id <TASK_ID>
```

### 10. agent 把任务改成等待人工

```bash
pnpm taskos agent-task update \
  --id <TASK_ID> \
  --state waiting_human \
  --notes "飞书用户搜索需要额外授权，消息尚未实际发送"
```

### 11. agent 标记执行完成

```bash
pnpm taskos agent-task update \
  --id <TASK_ID> \
  --state completed \
  --notes "已完成发送并记录结果"
```

### 12. 查询任务详情与依赖

```bash
pnpm taskos task get --id <TASK_ID>
pnpm taskos task deps --id <TASK_ID>
```

## 认证变量

```bash
export TASK_OS_BASE_URL="http://task.aipr.online/api"
export TASK_OS_TOKEN="你的写入 token"
export TASK_OS_AGENT_TOKEN="你的 agent token"
```

## 返回说明

所有写操作都走 `ChangeSet -> Policy -> Apply`。

CLI 默认行为：

- 先 `POST /changesets:propose`
- 如果 `policyDecision=ALLOW` 且没有 `--dry-run`，自动 `POST /changesets/:id/apply`
- 如果返回 `REQUIRE_APPROVAL`，CLI 只输出 proposed 结果，不会强行 apply

如果你只想预览变更：

```bash
pnpm taskos task update --id <TASK_ID> --status doing --dry-run
```
