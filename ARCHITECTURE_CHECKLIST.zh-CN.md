# 任务管理操作系统（参考 TickTick）- 开发架构清单

本文档是一份用于构建“跨客户端互通、面向 agent、人与 AI 协作”的任务管理操作系统的开发检查清单。

## 0) 产品范围（北极星）

- [ ] Agent 优先：系统首先是“可被 agent 安全操作的任务 OS”，必须提供稳定的语义动作 API（不仅 CRUD）、事件流、幂等写入、可审计、可回滚。
- [ ] 人与 AI 协作：默认“提案 -> 审批 -> 应用 -> 回写证据”，对高风险操作设置策略门禁与审批流。
- [ ] 跨客户端互通：为第三方客户端提供开放标准基线（CalDAV VTODO），作为兼容表面而非权威模型。
- [ ] 个人效率体验对齐：在上层客户端实现清单/项目、任务、子任务、优先级、标签、重复任务、提醒、日历视图、快速收集、搜索等 TickTick 式能力。
- [ ] 本地优先友好：离线读写、可预测冲突策略、多端快速同步。

## 1) 总体架构（模块）

### 1.1 边缘层 / 接入接口

- [ ] 原生 API：REST/JSON（内部可用 gRPC）。写入侧以 ChangeSet/语义操作为中心；读取侧提供高效查询。
- [ ] 实时通道：SSE/WebSocket（为客户端与 agent 提供事件流订阅）。
- [ ] CalDAV 网关：VTODO 读写翻译层 + 能力降级规则。
- [ ] Webhook / 事件订阅：向外发出事件，供集成/agent 使用。

### 1.2 核心服务（优先模块化单体；需要时再拆分）

- [ ] 身份与访问（IAM）：认证（authn）+ 授权（authz）+ 组织/工作区成员关系 + agent principal。
- [ ] 变更管理（ChangeSet/Approval）：提案（propose）/审批（approve）/应用（apply）作为写入的统一入口（支持 dry-run 与 computed diff）。
- [ ] 策略引擎（Policy Engine）：RBAC/ABAC + 风险打分 + 审批要求（对每个 ChangeSet 做 ALLOW/REQUIRE_APPROVAL/DENY 决策）。
- [ ] 审计/活动日志（Audit/Activity）：所有 apply 必须生成不可抵赖的变更记录（actor/run_id/changeset_id）。
- [ ] 事件与出站（Events/Outbox）：可靠发布领域事件，支持订阅、webhook、重放与追踪。
- [ ] Agent 编排器：运行（runs）、工具调用记录、审批协同、回滚、配额、可观测性。
- [ ] 任务图：任务、项目/清单、子任务、依赖、重复展开。
- [ ] 自动化/工作流：规则、触发器、动作、安全门禁与编排。
- [ ] 同步引擎：离线同步协议、冲突处理、增量变更订阅/拉取。
- [ ] 排程：时间块、工作时间、容量、自动重排。
- [ ] 通知：提醒、投递、重试、回执、去重。
- [ ] 附件/链接：对象存储元数据、权限继承。
- [ ] 搜索：全文检索 + 可选向量索引（用于 AI 检索）。

### 1.3 数据平面

- [ ] 权威数据库：Postgres（推荐）作为 source of truth。
- [ ] 对象存储：S3 兼容，用于附件。
- [ ] 可选：当 DB-driven outbox 不够用时，引入事件总线（NATS/Kafka）。
- [ ] 可选：Redis 用于缓存、限流、临时锁。

## 2) 领域模型（最小可行“硬骨架”）

尽早定义这些实体，后续 agent/审批/审计能力会被它们解锁。

- [ ] 工作区/组织（Workspace/Org）：多租户边界；计费/管理对接点。
- [ ] 用户 + 群组/团队（User + Group/Team）：成员关系、外部访客。
- [ ] 项目/清单（Project/List）：类 TickTick 的清单容器；后续再加团队空间。
- [ ] 任务（Task）：
  - [ ] `title`, `description`, `status`, `priority`, `tags`
  - [ ] `due_at`, `start_at`, `estimated_minutes`
  - [ ] `assignee_id`, `watcher_ids`（团队）
  - [ ] `parent_task_id`（子任务）
  - [ ] `deleted_at`（软删除）
  - [ ] `version`（乐观并发控制）
- [ ] 任务实例（TaskInstance，用于重复）：
  - [ ] 重复规则存储（RRULE）+ 例外处理
  - [ ] 实例覆盖（完成、截止覆盖、跳过）
- [ ] 提醒（Reminder）：
  - [ ] 调度（绝对或相对）、通道、时区正确性
  - [ ] 投递回执、重试、去重键
- [ ] 时间块（TimeBlock，日历/timeboxing）：
  - [ ] 时间范围、与任务关联、约束、自动移动规则
- [ ] 依赖（Dependency）：
  - [ ] `blocks` / `blocked_by` 边
  - [ ] 环检测规则
- [ ] 评论 + 附件 + 链接：上下文打包。
- [ ] 活动/审计事件（Activity/AuditEvent）：
  - [ ] `actor_type`（human/agent/integration/system）
  - [ ] `actor_id`, `correlation_id`/`run_id`
  - [ ] `before`/`after`（或 patch）、时间戳
- [ ] 自动化规则 / 工作流（AutomationRule / Workflow）：
  - [ ] 触发器、条件、动作、安全门禁
- [ ] Agent 运行记录（AgentRun）：
  - [ ] 输入上下文引用、计划、工具调用、产物、错误、回滚点
- [ ] ChangeSet + Approval（见第 4 节）：一等公民的变更管理。
- [ ] AgentPrincipal / Token：
  - [ ] agent 身份、令牌、作用域（scopes）、配额与吊销
- [ ] PolicyRule（可选）：
  - [ ] 策略规则实体（早期可硬编码，后续配置化/可视化）

## 3) 互通性（CalDAV VTODO 基线）

### 3.1 原则

- [ ] 内部权威模型 != CalDAV 模型。CalDAV 是兼容/互通表面。
- [ ] 通过 CalDAV 的写入必须进入同一套 ChangeSet/Policy/Approval/Audit 流水线，避免出现绕过审计/审批的写入通路。
- [ ] 定义内部实体与 VTODO 之间的确定性映射。
- [ ] 定义降级/升级行为（与第三方客户端往返同步会丢失什么）。
- [ ] 不要假设未知 `X-` 扩展字段在第三方客户端编辑后还能保留。

### 3.2 VTODO 映射清单

- [ ] UID <-> task_id
- [ ] SUMMARY <-> title
- [ ] DESCRIPTION <-> description（纯文本；考虑剥离富文本）
- [ ] STATUS/COMPLETED/PERCENT-COMPLETE <-> status/completion
- [ ] DTSTART, DUE <-> start_at/due_at
- [ ] RRULE/EXDATE/RDATE <-> 重复模型（TaskInstance）
- [ ] PRIORITY <-> priority 映射
- [ ] CATEGORIES <-> tags（定义转义与规范化规则）
- [ ] RELATED-TO <-> 依赖/父子链接（尽力而为）
- [ ] 提醒（VALARM）<-> reminders（尽力而为；语义不完全一致）
- [ ] 参与者/组织者：可选；决定是否通过 VTODO 暴露 assignee

### 3.3 网关行为

- [ ] 并发：CalDAV 更新使用 If-Match/ETag，避免盲覆盖。
- [ ] 冲突解决：定义当原生 API 与 CalDAV 同时更新时的服务端规则。
- [ ] 能力标志：对客户端/agent 暴露“支持特性”文档。
- [ ] 导入/导出：
  - [ ] 导出 ICS（VTODO）作为基线
  - [ ] 导出 JSON 用于全保真备份/迁移

## 4) 面向 agent 的变更管理（安全的增/查/改/删）

### 4.1 agent 身份

- [ ] agent principal 类型：
  - [ ] OAuth 客户端凭证 / 服务账号
  - [ ] 开发者 PAT（个人访问令牌）
  - [ ] 委托/代办（on-behalf-of）支持（可选，后续）
- [ ] Scopes 与最小权限：
  - [ ] 按 workspace
  - [ ] 按 project/list
  - [ ] 按动作类别（read/write/delete/notify/export）

### 4.2 语义动作 API（优先于原始 CRUD）

- [ ] 所有写入（人类客户端、CalDAV、集成与 agent）都应通过 ChangeSet 流水线；如提供 CRUD，只能作为语义操作的薄封装。
- [ ] 语义操作必须可验证、可幂等、可审计，并能生成可读的 computed diff。
- [ ] 提供操作例如：
  - [ ] 收件箱分拣（聚类/去重、提出澄清问题）
  - [ ] 任务拆解（目标 -> 子任务）
  - [ ] 重排 / 规划一天 / 规划一周（时间块 + 截止）
  - [ ] 依赖管理（设置 blocks/blocked_by）
  - [ ] 带约束的批量更新（安全分批）

### 4.3 ChangeSet（提案）+ Approval（评审）+ Apply（应用）

将“变更”作为可评审的对象，默认先 propose 再 apply；高风险操作必须审批。

- [ ] `ChangeSet` 对象字段：
  - [ ] `changeset_id`, `created_by_actor`, `created_at`
  - [ ] `idempotency_key`（必填）
  - [ ] `operations[]`（语义操作）
  - [ ] computed_diff 概要（服务端生成）
  - [ ] `risk_score` + `policy_decision`（ALLOW / REQUIRE_APPROVAL / DENY）
  - [ ] `status`（proposed/approved/applied/rejected/expired）
- [ ] `Approval` 字段：
  - [ ] `approval_id`, `approvers`（users/groups）, `decision`, `decided_at`, `reason`
- [ ] Apply 规则：
  - [ ] Apply 必须幂等。
  - [ ] Apply 使用乐观并发，冲突以结构化错误返回。
  - [ ] Apply 成功后必须发布领域事件，并写入审计日志（同一 correlation id）。
  - [ ] 删除默认软删除 + 保留窗口；硬删除需要特权。

### 4.4 API 端点（示例形态）

- [ ] 读取：
  - [ ] `GET /tasks`, `GET /tasks/{id}`, `GET /projects`, `GET /events`（SSE）
- [ ] 提案：
  - [ ] `POST /changesets:propose`（支持 `dry_run=true`）
- [ ] 评审：
  - [ ] `POST /approvals/{id}:approve`, `POST /approvals/{id}:reject`
- [ ] 应用：
  - [ ] `POST /changesets/{id}:apply`（或审批通过后自动 apply）
- [ ] 回滚：
  - [ ] `POST /agent-runs/{id}:rollback`（尽力而为；范围受限）

## 5) 同步 + 离线 + 冲突策略

### 5.1 客户端存储与同步

- [ ] 客户端本地 DB（SQLite/Realm）。
- [ ] 同步协议支持：
  - [ ] 通过游标增量拉取（since/after token）
  - [ ] 带幂等键的批量推送
  - [ ] 实体级版本控制（row version）
- [ ] 客户端离线写入建议以“语义操作 + 幂等键”记录，在线时提交为 ChangeSet（保证策略/审计一致）。
- [ ] 避免只用“全局最后写入者获胜（LWW）”作为唯一策略。

### 5.2 冲突处理（MVP -> 进阶）

- [ ] MVP：
  - [ ] 对不重叠编辑做字段级合并
  - [ ] 关键字段的重叠编辑显式提示冲突
- [ ] 进阶（可选）：
  - [ ] 事件溯源（event-sourcing）+ 重放，用于审计与回滚
  - [ ] 只有在确实需要大规模自由文本实时协同编辑时才考虑 CRDT

### 5.3 幂等与重试

- [ ] 所有来自 agent/集成的写入必须包含 `idempotency_key`。
- [ ] 服务端按 key+actor+scope 存储幂等结果。
- [ ] 为客户端与 agent 文档化安全重试语义。

## 6) 提醒与通知（可靠性优先）

- [ ] 提醒调度模型：
  - [ ] 绝对时间、相对截止、重复提醒
- [ ] 投递通道：
  - [ ] push（APNs/FCM）、邮件、短信（可选）、应用内
- [ ] 去重：
  - [ ] 确定性 `notification_id`
  - [ ] 回执/ACK 用于停止重复投递
- [ ] 重试策略：
  - [ ] 指数退避
  - [ ] 死信队列/告警报告
- [ ] 时区正确性测试套件。

## 7) 搜索与 AI 检索

- [ ] 全文检索（Postgres FTS 或专用引擎）。
- [ ] 向量索引（早期可选；agent 使用增长后会更重要）：
  - [ ] 为任务标题/描述/评论/产物生成 embeddings
  - [ ] 向量的租户隔离
- [ ] 上下文打包：
  - [ ] 为任务附加“上下文卡”：链接、决策、产物、约束、验收标准

## 8) 事件、自动化与集成

### 8.1 领域事件

- [ ] 定义规范事件：
  - [ ] task.created/updated/completed/deleted
  - [ ] task.assigned
  - [ ] task.due_soon/overdue
  - [ ] dependency.blocked/unblocked
  - [ ] changeset.proposed/approved/applied/rejected
  - [ ] agent_run.started/succeeded/failed/rolled_back

### 8.2 投递机制

- [ ] 第一方客户端用 SSE/WebSocket。
- [ ] 外部系统用 Webhook（签名 + 重试）。
- [ ] 可靠事件发布用 Outbox 模式。

### 8.3 工作流引擎

- [ ] 规则编排：
  - [ ] 触发器、条件、动作
  - [ ] 允许将“agent 动作”作为步骤（受策略约束）
- [ ] 护栏：
  - [ ] 限流、递归检测、紧急停用开关

## 9) 安全、隐私与合规

- [ ] 全链路租户隔离（查询、索引、缓存）。
- [ ] 加密：
  - [ ] 静态加密（DB + 对象存储）、传输加密（TLS）
- [ ] 密钥管理与轮换。
- [ ] PII 处理与数据导出。
- [ ] 审计日志：
  - [ ] 不可抵赖目标
  - [ ] 保留策略
- [ ] 删除：
  - [ ] 默认软删除
  - [ ] 硬删除需要更高权限并记录日志
- [ ] agent 保护措施：
  - [ ] 高风险动作必须审批
  - [ ] 按 agent principal 的动作白名单
  - [ ] “只读模式”与“dry-run 模式”

## 10) 可观测性与运维

- [ ] 结构化日志 + 关联 ID：
  - [ ] `request_id`, `actor_id`, `agent_run_id`, `changeset_id`
- [ ] 指标：
  - [ ] API 延迟、错误率、队列深度、通知投递成功率
- [ ] 链路追踪（OpenTelemetry）。
- [ ] 管理工具：
  - [ ] 重放 Webhook、查看 ChangeSet、吊销 token、审计查询
- [ ] 备份与灾难恢复：
  - [ ] DB 备份 + 恢复演练
  - [ ] 对象存储版本管理（如可行）

## 11) API 与 Schema 文档

- [ ] 原生 API 的 OpenAPI。
- [ ] CalDAV 能力说明文档：
  - [ ] 支持哪些字段
  - [ ] 降级行为
  - [ ] 已知限制
- [ ] agent 工具文档：
  - [ ] 语义操作
  - [ ] 审批策略行为
  - [ ] 幂等要求
- [ ] 错误模型：
  - [ ] 冲突、策略拒绝、需要审批、校验错误

## 12) 建议实施计划（分阶段）

### 阶段 A：Agent-First Core（P0，先把“可控可审计的写入”打牢）

- [ ] IAM + agent principal + scopes（最小权限）
- [ ] ChangeSet/Approval：propose/approve/apply（dry-run + computed diff）
- [ ] Policy Engine：对 ChangeSet 做 ALLOW/REQUIRE_APPROVAL/DENY（最小规则集）
- [ ] AuditEvent：所有 apply 必须产生审计记录（actor/run_id/changeset_id）
- [ ] AgentRun：记录输入、计划、工具调用、产物、错误、回滚点
- [ ] 事件流（SSE/WS）+ Outbox（changeset/agent_run/task 的关键事件）
- [ ] 最小任务域（Project/List + Task + soft delete + version + idempotency）
- [ ] 最小“审批队列/运行记录”界面或 API（供人类介入）

### 阶段 B：个人效率体验（P1，逐步接近 TickTick）

- [ ] 收件箱（Inbox）与快速捕获入口（含批处理）
- [ ] 重复（RRULE）+ TaskInstance（常见规则 + 例外）
- [ ] 提醒（push + 去重 + 回执 + 重试）与跨时区测试
- [ ] 排程/时间块（TimeBlock）与基础自动重排（可选分里程碑）
- [ ] 搜索（FTS）与基础“上下文卡”（links/attachments）

### 阶段 C：跨客户端互通 + Local-first（P2）

- [ ] CalDAV VTODO 网关（读/写基线 + ETag 并发）
- [ ] 能力文档（支持字段/降级策略/已知限制）
- [ ] 导出/导入（ICS + JSON）
- [ ] 离线同步协议 + 本地 DB 客户端参考实现（字段级合并 + 冲突提示）

### 阶段 D：团队协作 + 高级自动化（P3）

- [ ] Workspaces、RBAC、共享、分配、评论与活动流
- [ ] 依赖 + blocked/unblocked 语义与可视化
- [ ] 高级审批：群组审批人、升级、TTL、审批策略配置 UI
- [ ] Workflow Engine：触发器/条件/动作，允许 agent step（受策略约束）
- [ ] 向量搜索 + 上下文打包增强
- [ ] 回滚能力改进 + 模拟/干运行工具覆盖更多操作

## 13) 验收标准（Definition of Done）

- [ ] 由以下方式创建的任务：
  - [ ] 原生客户端
  - [ ] CalDAV 客户端
  - [ ] agent（通过 changeset）
  ...在各端可见且一致。
- [ ] 一个高风险的 agent 删除动作：
  - [ ] 被转换为提案
  - [ ] 由人类审批通过
  - [ ] 应用后有完整审计链路
  - [ ] 在保留窗口内可恢复
- [ ] 任意一次 agent 写入：
  - [ ] 必须落到 ChangeSet -> Policy ->（可选 Approval）-> Apply 流水线
  - [ ] 必须可追溯到 `agent_run_id`/`changeset_id`，并产生对应事件
- [ ] 离线编辑同步后产生确定性的冲突结果。
- [ ] 提醒投递可靠，并且可跨时区测试。
