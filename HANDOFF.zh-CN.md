# Handoff / 开发进度文档（Task OS：Agent-first + TickTick 风格）

更新时间：2026-02-15
仓库根目录：`/Users/wmz/Desktop/ssh skills`

本文件用于你在新窗口快速恢复上下文：已经做了什么、现在能跑到哪、还缺什么、下一步建议按 `DEV_TODOLIST.zh-CN.md` 从哪里继续。

---

## 1. 当前定位（一句话）

已跑通 Agent-first 写入流水线（ChangeSet/Policy/Approval/Audit/Outbox/SSE）+ TickTick 风格个人效率体验的 P1 子集（Inbox/Today/Upcoming/Next7/Board/Trash/Done/搜索/重复实例/提醒/通知设置/上下文 links），并有 API + Web UI + 测试覆盖。**正式版增加了 API 限流、审计保留策略、紧急禁用开关、邮件通知、评论 @提及、SLA 跟踪等企业级特性。**

---

## 2. 运行方式（本地）

### 2.1 Postgres（Docker Compose）
- `docker compose up -d`（根目录 `docker-compose.yml`）

### 2.2 API
- 目录：`apps/api`
- 迁移：`pnpm -C apps/api db:migrate`
- 种子：`pnpm -C apps/api seed`
  - human token 写入：`apps/api/.dev.tokens.json`
- 启动：`pnpm -C apps/api dev`

### 2.3 Web
- 目录：`apps/web`
- 启动：`pnpm -C apps/web dev`
- token：从 `apps/api/.dev.tokens.json` 拷贝到 UI 顶部 token 输入框

---

## 3. 关键架构（已实现）

### 3.1 “所有写入必须走流水线”
- 写入流程：`POST /changesets:propose` -> Policy(ALLOW/REQUIRE_APPROVAL/DENY) ->（可选）`/approvals/:id/approve` -> `POST /changesets/:id/apply`
- apply 事务内：业务写入 + audit_events + outbox_events
- SSE：`GET /events` 从 outbox_events 拉流

### 3.2 主要技术栈
- API：Fastify + Postgres + Drizzle + Zod + SSE
- Web：Vite + React（UI 基本集中在 `apps/web/src/ui/App.tsx`）

---

## 4. 已完成（按 DEV_TODOLIST 的阶段映射）

### A 阶段（P0）核心：Agent-first Core
- IAM/Actor（human/agent/integration/system）贯穿鉴权、审计、事件
- ChangeSet/Policy/Approval/Apply（幂等、并发冲突结构化错误）
- AuditEvent + Outbox + SSE events（changeset/approval/task/notification/reminder/agent_run）
- AgentPrincipal + Token mint（Settings 页可生成 token）
- Search：任务/清单/审批/agent runs 分组返回与 UI 展示
- **正式版新增**：
  - API 限流（100 req/min per actor/IP）
  - 紧急 Agent 禁用开关（`TASK_OS_DISABLE_AGENT_WRITES=true` 或 `POST /system/emergency-switch`）
  - 审计日志保留策略（可配置 retention_days + 自动清理 scheduler）

### B 阶段（P1）个人效率体验：已落地子集
- Inbox：`draft` 任务模型 + 快速捕获 + 批量整理/批量删除
- Smart Lists：All/Inbox/Today/Tomorrow/Upcoming/Next7/Board/Done/Trash
  - Sidebar 展示策略（MVP）：Done/Trash 只有非空才显示
- Today：Overdue/Today 分区 + 单项完成 +（MVP）批量改期先 dry-run 预览 diff，再创建 changeset
- Upcoming：
  - `/upcoming`（从 tomorrow 起）与 `/next7`（从 today 起）
  - day/week 分组切换
  - drag 改期（仅普通 task；instance 禁止）
- Board View：
  - 分组列：Status / Priority / Tag（Has/Missing 二分列）
  - drag 生成 `task.update`
- Trash：软删列表 + Restore
- RRULE：
  - 存储：task.rrule + task.rrule_tzid
  - 展开：`GET /task-instances`（合并 override）
  - 例外：跳过/改单次状态/改单次标题/修改后续（split recurrence）
- Reminders/Notifications：
  - reminder.create（absolute/relative_due）+ 去重 dedupeKey
  - reminders tick（已内置后台 scheduler 自动触发；仍保留手动 endpoint 供调试）+ dead letter + ack
  - 通知设置（workspace 级）+ DND 抑制 tick 投递
  - relative_due reminder 会随 dueAt 变更自动重算（reminder.updated）
  - **正式版新增**：
    - 邮件通知通道（SMTP 配置 + email_deliveries 投递跟踪）
    - 评论 @提及解析（`comment_mentions` 表 + 自动创建通知）
    - 用户级通知设置（`user_notification_settings` + 按事件类型偏好）
- 上下文卡（links MVP）：
  - task_links 表
  - `task.link.add/remove` + `GET /task-links`
  - Task Inspector 展示/增删 links
- 导出（Stage C 提前启动，read-only）
  - `GET /export/ics`（VTODO）
  - `GET /export/json`（全保真备份：lists/tasks/links/reminders/notifications/audit 等；支持 query 控制包含范围）
- 导入（Stage C 启动，propose only）
  - `POST /import/ics:propose`：上传 ICS（VTODO）文本（JSON body: `{ idempotency_key, list_id?, force_list_id?, dry_run?, ics }`），服务端解析成 operations 并创建 ChangeSet（后续按正常审批/应用流程走）
  - `POST /import/json:propose`：上传 `/export/json` 的全保真备份（JSON body: `{ idempotency_key, dry_run?, include_deleted?, include_drafts?, include_links?, include_instance_overrides?, include_reminders?, include_notification_settings?, export }`）
    - 会创建新 list/task（生成新 UUID 并重写引用），避免跨 workspace 的全局主键冲突；按 list 名称若已存在则复用现有 list。

---

## 5. 主要数据库迁移（drizzle）

- `apps/api/drizzle/0004_remarkable_edwin_jarvis.sql`
  - reminders, notifications
- `apps/api/drizzle/0005_wide_tarot.sql`
  - task_instance_overrides 增加 title_override/description_override
- `apps/api/drizzle/0006_spry_notification_settings.sql`
  - workspace_notification_settings
- `apps/api/drizzle/0007_task_links.sql`
  - task_links
- `apps/api/drizzle/0008_time_blocks.sql`
  - time_blocks
- `apps/api/drizzle/0009_push_delivery.sql`
  - push_deliveries
- `apps/api/drizzle/0010_safe_dragon_man.sql`
  - agent_runs 增强
- `apps/api/drizzle/0011_p3_collab_acl.sql`
  - list_members, task_watchers, task_comments, task_dependencies
- `apps/api/drizzle/0012_outbox_consumers.sql`
  - outbox_consumers
- `apps/api/drizzle/0013_push_deliveries_retry.sql`
  - push_deliveries 重试字段
- `apps/api/drizzle/0014_p3_automation.sql`
  - workspace_approval_settings, workflows, workflow_runs, webhook_subscriptions, webhook_deliveries, embeddings
- `apps/api/drizzle/0015_optional_modules.sql`
  - focus_sessions, habits, habit_entries, anniversaries
- `apps/api/drizzle/0016_user_device_notification_settings.sql`
  - user_notification_settings, device_notification_settings
- `apps/api/drizzle/0017_planning_preferences.sql`
  - planning_preferences, unavailable_times
- `apps/api/drizzle/0018_shallow_adam_warlock.sql`（正式版）
  - workspace_audit_settings, comment_mentions, smtp_settings, email_deliveries
  - approvals.sla_breached, user_notification_settings.event_type_preferences

（journal：`apps/api/drizzle/meta/_journal.json`）

---

## 6. 已实现的语义操作（Operations）

完整说明见：`docs/operations.md`

核心：
- list.create / list.reorder
- task.create / task.update / task.soft_delete / task.restore
- task.instance.set_status / task.instance.override
- task.recurrence.modify_future（split recurrence）
- reminder.create / reminder.cancel / reminder.retry
- notification.ack
- notification_settings.update
- task.link.add / task.link.remove
- **正式版新增**：
  - user_notification_settings.update（用户级通知偏好 + 按事件类型）
  - comment.create（评论 + @提及解析）
  - comment.delete

---

## 7. 关键 API 端点（摘要）

读取：
- `GET /lists`
- `GET /tasks`（支持 `status/list_id/due_from/due_to/q/include_deleted/only_deleted/limit/cursor`）
- `GET /tasks/:id`
- `GET /task-instances`
- `GET /task-links?task_id=...`
- `GET /audit-events?resource_type=...&resource_id=...`
- `GET /approvals?decision=pending|approved|rejected`（**正式版增强**：支持 `actor_type/actor_id/risk_score_min/risk_score_max/sla_breached/escalated/created_from/created_to` 过滤）
- `GET /agent-runs`
- `GET /search?q=...`
- `GET /notifications?status=pending|acked`
- `GET /reminders?status=scheduled|sent|acked|canceled|dead`
- `GET /notification-settings`
- `GET /export/ics`
- `GET /events`（SSE）

写入（统一入口）：
- `POST /changesets:propose`（支持 `dry_run=true`）
- `POST /changesets/:id/apply`
- `POST /approvals/:id/approve|reject`

调度（MVP）：
- `POST /reminders/tick`
  - 会返回 push 投递汇总（若已注册 push device）
 - `GET /push/devices` / `POST /push/devices:register` / `POST /push/devices/:id:disable`
 - `GET /push/deliveries`（调试：查看投递记录）

系统管理（正式版新增）：
- `GET /audit-settings` / `PATCH /audit-settings`（审计保留策略）
- `POST /audit-settings:cleanup`（手动触发清理）
- `GET /system/emergency-switch` / `POST /system/emergency-switch`（紧急 Agent 禁用开关）

---

## 8. Web UI（路由概览）

UI 主文件：
- `apps/web/src/ui/App.tsx`

路由：
- `/inbox` `/today` `/tomorrow` `/upcoming` `/next7`
- `/board` `/lists` `/search`
- `/done` `/trash`
- `/notifications` `/approvals` `/agent-runs` `/settings`

---

## 9. 已跑通过的测试（最近一次）

- 单测/集成：`pnpm -r test`
- 构建：`pnpm -r build`
- E2E：`pnpm -C apps/web e2e`

主要测试文件：
- `apps/api/test/pipeline.test.ts`
- `apps/api/test/export_ics.test.ts`
- `apps/web/e2e/pipeline.spec.ts`

---

## 10. 已知限制（MVP 明确不做/暂缺）

提醒/推送：
- Push（MVP）：已支持 PushDevice 注册 + 自动 reminders 调度 + PushDelivery 记录；默认 dev provider（仅记录，不真实发到手机）；可选启用 FCM(legacy)（`TASK_OS_PUSH_PROVIDER=fcm` + `FCM_SERVER_KEY`）或 APNs（`TASK_OS_PUSH_PROVIDER=apns` + `APNS_TEAM_ID/APNS_KEY_ID/APNS_TOPIC/APNS_PRIVATE_KEY`，可选 `APNS_SANDBOX=1`）
- 通知设置为 workspace 级，未到 user/device 级

RRULE：
- instance 的 dueAt 作为 occurrence 标识；单次改期（move one occurrence）暂未做，避免身份漂移

Board/Upcoming：
- 只支持普通 task 的拖拽改期；instance 拖拽改期禁用（提示去 inspector 用 modify_future）

上下文卡：
- 仅 links；attachments/metadata 未做

互通/同步：
- 已有：ICS/JSON 导出、ICS 导入（VTODO -> ChangeSet）、JSON 导入（备份 -> ChangeSet）
- ✅ 已做：CalDAV Gateway（VTODO 读写 + ETag/If-Match + 全部走 ChangeSet，actor=integration）+ 能力文档 `docs/caldav.md` + Web 设置页 CalDAV token 生成入口。
- 仍缺：导入冲突策略与权限控制完善（去重/合并规则细化；JSON 导入权限治理等）、离线同步冲突 UI/客户端本地 DB 参考实现（已实现 Sync API：cursor feed + batch push）
- JSON 导入当前策略：为避免跨 workspace 主键冲突，**会创建新 list/task UUID 并重写引用**（更接近“导入到新空间”，不是 1:1 恢复同一套 ID）

---

## 11. 后续未做清单（从 DEV_TODOLIST 继续的建议顺序）

按价值与依赖给一个建议优先级（仍以 `DEV_TODOLIST.zh-CN.md` 为准）：

### P1 继续补齐（个人效率“可日用”）
1. Push：APNs provider（HTTP/2 token-based）补齐 + 客户端 device-level 通知偏好（当前仅 workspace 级）+ delivery 回执/重试策略增强
2. 通知设置：从 workspace 级演进到 user/device 级（默认提醒/勿扰/通道开关）
3. TimeBlock：Calendar 周/日视图 + 多日 TimeBlock 展示/交互（Today 时间轴 + Calendar 月视图已做；并决定是否对 CalDAV 暴露）
4. agent 排期：已做 “Plan Today” MVP（生成 TimeBlocks -> ChangeSet ->（可能）审批）；规划本周/工作时间模板/不可用时间未做
5. 上下文卡：attachments 元数据最小集 + inspector 展示（S3 之后）
6. 时区测试套件：重复跨时区/夏令时不漂移（自动化）

### P2（互通）
1. ✅ CalDAV Gateway（读写基线 + If-Match/ETag + actor=integration 全部走 ChangeSet）
2. 导入治理补齐：ICS/JSON 导入的去重/冲突/权限（按 UI_SPEC/PRD：JSON 导入需要管理员权限）
3. 能力文档 + 降级策略（对外可查：支持字段、丢失假设、冲突行为）
4. 导出增强（按 PRD）：JSON 真全保真（时间块/依赖/审计引用等覆盖面核对 + 版本化）

### P2/P3（同步/离线/协作）
- ✅ Sync API：cursor 增量拉取（`GET /sync/feed`）+ 批量推送（`POST /sync/push`）（幂等 + expected_version）
- ⬜ 客户端本地 DB 参考实现 + 冲突 UI
- 团队协作：RBAC/共享/评论/依赖/附件/工作流/向量检索 等

---

## 12. 开发入口（你在新窗口继续时的“从哪改起”）

最常改的文件：
- API 路由与 apply：`apps/api/src/http/routes.ts`
- Policy：`apps/api/src/domain/policy.ts`
- Diff：`apps/api/src/domain/compute_diff.ts`
- DB schema：`apps/api/src/db/schema.ts`
- Web UI：`apps/web/src/ui/App.tsx`
- Web API client：`apps/web/src/api/client.ts`
- 清单驱动：`DEV_TODOLIST.zh-CN.md`

---

## 13. DEV_TODOLIST 对照交接（已完成 / 未完成）

说明：这里按 `DEV_TODOLIST.zh-CN.md` 的意图做“落地对照”，用于新窗口快速接手。标记：
- ✅ 已完成：已有实现 + 测试/可用入口
- 🟨 部分完成：有 MVP，但与 TODO/PRD 仍有明显差距
- ⬜ 未开始：基本没做

### 13.1 里程碑（Milestones）
- ✅ M0：Agent-first 基座可跑通
- ✅ M1：人类介入入口可用（Approvals/AgentRuns UI）+ 写入走流水线可追溯
- ✅/🟨 M2：个人效率可日用（已覆盖 Inbox/Today/Upcoming/RRULE/提醒；Push 已做 MVP；TimeBlock 已有 MVP；Plan Today MVP 已做；**正式版增加邮件通知、用户级通知设置**）
- 🟨 M3：互通与导入导出（已做 ICS/JSON 导入导出 + CalDAV Gateway/能力文档/并发治理；导入治理与冲突策略仍需补齐）
- 🟨 M4：离线同步（Sync API 已做；客户端本地 DB + 冲突 UI 未做）
- 🟨 M5：团队协作与高级自动化（**正式版增加评论、依赖、关注者、工作流、Webhook、向量存储**；RBAC/附件/UI 未做）

### 13.2 阶段 A（P0）Agent-first Core
- ✅ A1 数据平面与核心实体：Workspace/User/Member、List/Task、ChangeSet/Approval/Audit/Outbox、AgentRun、Token 等均已落库并贯穿
- ✅ A2 IAM + Actor 贯穿：actor/human/agent/integration/system + scopes（MVP）已实现
- ✅/🟨 A3 写入流水线：propose/policy/approval/apply 已实现
  - 🟨 `GET /projects` 未实现（当前以 lists 为核心）
  - 🟨 并发：已支持 `expectedVersion`；CalDAV Gateway 已实现 ETag/If-Match；原生 API 仍未提供 If-Match/ETag 体系（为 CalDAV/SYNC 预留）
- ✅/🟨 A4 审计与事件：Audit + Outbox + SSE 已实现
  - 🟨 Outbox worker/可靠投递（独立 worker、失败重试、告警）未做；当前 SSE 直接从 outbox 表轮询
- ✅ A5 AgentRun + 回滚 v0：已实现（best-effort rollback）
- 🟨 A6 文档：有 `openapi.json` + `docs/*.md`，但 OpenAPI/错误模型/工具文档仍可继续补齐

### 13.3 阶段 B（P1）个人效率体验
- ✅ Inbox + UI（draft + 快速捕获/整理/批处理）
- ✅ Smart Lists + Sidebar 展示策略（Done/Trash 非空显示）
- ✅ Today / Upcoming / Next7 / Board（含拖拽改期与策略门禁的 MVP 行为）
- ✅ Search（任务/清单/审批/运行记录分组）
- ✅ Trash（软删/恢复走流水线）
- ✅ RRULE + instances + 例外（skip/override/modify_future）
- 🟨 时区测试套件：未系统补齐（有基础实现，但缺“跨时区/夏令时不漂移”的自动化套件）
- ✅ Reminder（absolute/relative_due）+ 去重/回执/重试/死信（scheduler 自动 tick）
- ✅ Push（MVP）：device 注册 + delivery 记录 + dev provider / FCM(legacy)
- 🟨 通知设置：目前为 workspace 级（**正式版已增加 user 级 + 按事件类型偏好**；device 级仍未做）
- 🟨 TimeBlock：已落库 + 语义操作 + `GET /timeblocks` + Today 时间轴拖拽（Calendar 月/周视图未做）
- 🟨 Calendar：已做 Web 月视图（`/calendar`）展示任务+TimeBlocks，支持拖拽改期/移动（周/日视图未做）
- 🟨 agent 排期：已做 “Plan Today” MVP（`POST /planning/today:propose` + Today 页按钮）；规划本周/偏好模板/不可用时间未做
- 🟨 上下文卡：links 已做；attachments/元数据未做

### 13.4 阶段 C（P2）互通 + Local-first
- ✅ CalDAV Gateway（读写/并发/降级/能力文档/UI 连接）（已做）
- 🟨 导出：`GET /export/ics`、`GET /export/json` 已做；`export/json` 已包含 `time_blocks`；“真全保真覆盖面（依赖/更多审计引用等）”待核对与扩展
- 🟨 导入：`POST /import/ics:propose`、`POST /import/json:propose` 已做（均生成 ChangeSet）；但冲突策略/权限控制/能力说明未做
- ✅ Sync API（cursor feed / batch push）：`GET /sync/feed`、`POST /sync/push`
- ⬜ 客户端本地 DB 参考实现 + 冲突 UI（未做）

### 13.5 阶段 D（P3）团队协作 + 高级自动化
- ✅/🟨 团队协作（部分完成）：
  - ✅ task_comments（评论表 + API）
  - ✅ task_dependencies（依赖关系）
  - ✅ task_watchers（关注者）
  - ✅ list_members（清单成员 + ACL）
  - ✅ comment_mentions（@提及 + 通知）
  - 🟨 RBAC（基础角色已有，细粒度权限未做）
  - ⬜ 附件（attachments 未做）
- ✅/🟨 自动化（部分完成）：
  - ✅ workflows（工作流定义 + 运行记录）
  - ✅ webhook_subscriptions + webhook_deliveries（Webhook 订阅 + 投递）
  - ✅ embeddings（向量存储，JSONB 实现）
  - 🟨 工作流 UI 未做
  - 🟨 向量检索 UI 未做
