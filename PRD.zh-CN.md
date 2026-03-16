# PRD：Agent 优先、跨客户端互通、人与 AI 协作的任务管理操作系统（参考 TickTick）

文档版本：v0.2  
最后更新：2026-02-13  
参考架构清单：`ARCHITECTURE_CHECKLIST.zh-CN.md`

## 1. 背景与问题

个人与团队的任务管理工具普遍存在三类断层：

1. 跨客户端互通不足：数据被锁在单一产品/客户端里，第三方客户端难以稳定接入。
2. AI 时代交互断层：AI 通常只能“建议/总结”，无法在可控、安全、可审计的框架内真正执行并回写结果。
3. 多端与离线一致性复杂：离线编辑、弱网、并发修改导致冲突与体验不稳定。

本 PRD 目标是构建一个以 TickTick 式清单管理体验为上层能力，但在整体架构上坚持 **agent 优先**：所有写入在“提案/策略/审批/审计/事件”的统一流水线内完成，并在此基础上再提供开放互通（CalDAV）与本地优先体验的任务管理操作系统（Task OS）。

## 2. 产品目标（Goals）

### 2.1 北极星目标

- 面向 agent：系统首先是“可被 agent 安全操作的任务 OS”，提供稳定的语义动作 API、事件流、幂等写入、可审计与可回滚机制。
- 人与 AI 协作：默认“提案 -> 审批 -> 应用 -> 回写证据”，高风险操作必须经过策略门禁与审批。
- 跨客户端互通：提供 CalDAV VTODO 作为开放标准基线（兼容表面），第三方客户端可读写核心任务能力。
- 个人效率体验（TickTick 参考）：清单/项目、任务、子任务、优先级、标签、重复、提醒、日历视图、快速收集、搜索。
- Local-first 友好：离线可用、可预测冲突策略、多端快速同步。

### 2.2 成功度量（Success Metrics）

产品指标（建议按 Workspace/用户/客户端分维度统计）：

- Agent-first 覆盖率：所有写入（人类/集成/CalDAV/agent）走 ChangeSet 流水线的比例（目标 100%）。
- 审批效率：ChangeSet 从 propose 到 approve/reject 的耗时分布；待审堆积量。
- Policy 决策分布：ALLOW / REQUIRE_APPROVAL / DENY 的比例与原因分布。
- agent 执行闭环率：AgentRun 成功率、平均执行耗时、失败原因分布、重试次数。
- 回滚有效性：可回滚操作的覆盖率、回滚成功率、回滚耗时。
- 安全性：需要审批的变更中，审批前实际未落库的比例（目标 100%）。
- 任务捕获效率：从输入到落库的平均耗时；收件箱处理耗时。
- 计划采纳率：使用“今日/本周规划（含时间块）”的 DAU 占比。
- 同步体验：同步成功率、冲突率、冲突解决耗时。
- 通知可靠性：提醒投递成功率、重复投递率、回执覆盖率、跨时区错误率。
- 互通稳定性：CalDAV 读写成功率、ETag 冲突率、字段降级导致的信息丢失比例（可观测）。

## 3. 非目标（Non-goals）

以下内容不作为第一阶段必须交付的目标：

- 端到端加密（E2EE）与“服务器不可见内容”（可列为后续研究）。
- 大规模自由文本的无冲突实时协同编辑（CRDT）。
- 复杂项目管理（例如 Jira 级的看板泳道、史诗、复杂工作流与权限矩阵）。
- 全量“办公套件”能力（文档、知识库、OKR 等）。

## 4. 目标用户与角色（Personas）

- 个人用户（默认）：需要 TickTick 同等效率的跨端任务与提醒。
- 高级个人用户：需要 timeboxing、自动重排、自动化、命令式操作与可脚本化接口。
- 小团队成员：需要共享清单、任务分配、评论、活动记录、依赖与阻塞提醒。
- 工作区管理员：需要成员管理、权限、审计、策略与数据导出。
- 集成/agent 开发者：需要稳定 API、事件订阅、幂等与可预测错误模型。
- Agent（系统主体之一）：以受限权限执行语义动作，所有写入必须可追溯。

## 5. 核心概念与术语（Glossary）

- Workspace/Org：多租户边界；包含成员、项目/清单、策略配置。
- Project/List：清单容器（参考 TickTick），支持共享/权限继承（团队阶段）。
- Task：任务实体；包含优先级、标签、截止、开始、估时、状态等。
- Subtask：通过 `parent_task_id` 建模的任务树。
- TaskInstance：重复任务的“展开实例”，支持例外（跳过/改单次截止等）。
- Reminder：提醒计划与投递记录（含去重与回执）。
- TimeBlock：时间块，用于日历视图与 timeboxing。
- Dependency：依赖边（blocks/blocked_by），用于阻塞管理与风险预警。
- Activity/AuditEvent：系统记录的变更事实，包含 actor 与前后差异。
- AgentRun：一次 agent 执行的全链路记录（输入、计划、工具调用、产物、回滚点）。
- ChangeSet：一组可评审的变更操作（提案）。
- Approval：对 ChangeSet 的审批记录。
- Policy Engine：策略决策器，决定变更是允许、拒绝或需要审批。

## 6. 产品信息架构（IA）与核心页面

面向第一方客户端（Web/Mobile/Desktop）建议具备以下导航结构（MVP 可简化）：

- Inbox（收件箱）：所有“未整理输入”的统一入口，支持 AI 分拣与批处理。
- Approvals（审批）：待审 ChangeSet 队列（agent-first 的核心人机协作入口）。
- Agent Runs（agent 运行记录）：每次执行的可追溯与回滚入口（面向高级用户/管理员）。
- Today（今天）：今日任务与时间块。
- Upcoming（未来）：按日期/周视图查看。
- Calendar（日历）：TimeBlock 为一等公民（可选在 MVP 后半段上线）。
- Lists（清单/项目）：按 Project/List 组织任务。
- Search（搜索）：全文检索（向量检索后续）。
- Settings（设置）：账号、工作区、通知、CalDAV、API Token、策略等。

## 7. 关键用户旅程（User Journeys）

### 7.1 agent 提案 -> 审批 -> 应用（核心闭环）

1. agent 发起变更请求（语义操作集合），调用 `POST /changesets:propose`（可 `dry_run=true`）。
2. 服务端执行 Policy 决策：`ALLOW / REQUIRE_APPROVAL / DENY`，并生成 computed diff（用于展示与审计一致）。
3. 若为 `REQUIRE_APPROVAL`：进入 Approvals 队列；人类审批通过后系统 apply（或显式调用 apply）。
4. apply 后写入 AuditEvent、发布领域事件，并将结果/产物链接回写到 AgentRun。

验收：

- 任意一次写入都能追溯到 `changeset_id`；agent 写入还能追溯到 `agent_run_id`。
- 高风险操作在未审批前不会落库。

### 7.2 快速收集 -> 收件箱 -> 整理

1. 用户通过快捷入口（分享菜单/全局快捷键/语音/网页剪藏）输入一段自然语言。
2. 系统将输入落到 Inbox Item（可建模为 Task 的 `status=draft` 或独立实体）。
3. AI 提案：生成 ChangeSet（建议创建任务、拆分子任务、提取日期/提醒）。
4. 用户一次性确认/编辑后应用。

验收：

- 任何 AI 生成的批量变更都必须以 ChangeSet 的形式出现，并可一键撤销到应用前状态（至少对任务字段与时间块）。

### 7.3 agent 自动排期（timeboxing）

1. 用户发起“规划今天/本周”，选择工作时间与偏好（可保存为模板）。
2. agent 提案：生成 TimeBlocks 与任务排序、移动截止/开始时间的建议。
3. 用户审批后应用；系统写回 TimeBlocks，并记录 AgentRun 与 AuditEvent。

验收：

- agent 必须在政策允许范围内执行；若涉及高风险操作（批量改截止、跨清单移动、删除），必须进入审批队列。

### 7.4 第三方客户端互通（CalDAV）

1. 用户在第三方 CalDAV 客户端创建 VTODO。
2. CalDAV Gateway 将 VTODO 映射为内部 Task，并通过 ChangeSet/Policy/Audit 流水线写入（actor=integration）。
3. 第一方客户端与原生 API 立即可见该任务。

验收：

- CalDAV 写入必须支持 If-Match/ETag；冲突行为清晰可预测。
- 超出 VTODO 能力的字段按降级策略处理，并可在“能力说明文档”中查询。

## 8. 功能需求（按阶段与优先级）

本 PRD 将需求按四个阶段组织（对应架构清单第 12 节）。阶段 A 强制 agent-first 基座优先：先把“可控可审计的写入”跑通，再叠加 TickTick 式体验、互通与团队协作。

### 8.1 阶段 A：Agent-First Core（P0）

#### A1. 身份与权限（IAM + Agent Principal + Scopes）

- [ ] 用户与工作区：支持个人 workspace 创建与基础登录/会话（MVP）。
- [ ] agent principal：支持 OAuth client credentials 或服务账号（至少一种）；可选支持开发者 PAT。
- [ ] scopes：按 workspace、project/list、动作类别（read/write/delete/notify/export）。
- [ ] token 生命周期：创建、吊销、轮换（最小能力）。

验收：

- 任意 API 请求都能解析出 `actor_type/actor_id`，并在 Audit/Events/AgentRun 中一致呈现。

#### A2. ChangeSet/Approval/Policy（写入统一入口）

- [ ] `POST /changesets:propose`：支持 `dry_run=true`，返回 computed diff、风险评分与 `policy_decision`。
- [ ] `POST /changesets/{id}:apply`：幂等；支持乐观并发（ETag/If-Match 或 `expected_version`）。
- [ ] Approval：单人审批队列（MVP），支持 approve/reject + 理由。
- [ ] Policy 默认规则（可配置）：
  - [ ] 默认允许：创建/更新低风险字段（title/description/tags 等）。
  - [ ] 默认需要审批：删除、批量修改（尤其 due/start）、跨清单移动、外发通知/集成动作。
  - [ ] 默认拒绝：越权或超出 scope 的写入。
- [ ] 删除：默认 soft delete + 保留窗口；hard delete 特权化并强审计。

验收：

- 需要审批的 ChangeSet 在审批前不落库；apply 后必须生成审计记录并发布事件。

#### A3. 审计与事件（Audit + Event Stream）

- [ ] AuditEvent：所有 apply 记录 before/after（或 patch）、actor、`correlation_id`（`run_id/changeset_id`）。
- [ ] 事件流：`GET /events`（SSE），覆盖至少：
  - [ ] `changeset.*`、`approval.*`、`task.*`、`agent_run.*`
- [ ] Outbox：保证事件与数据一致发布（可先 DB outbox）。

验收：

- 仅通过事件流 + 审计日志即可重建关键变更时间线（最小粒度到 changeset）。

#### A4. AgentRun（可观测 + 回滚最小集）

- [ ] AgentRun：started/succeeded/failed；关联 `changeset_id`；记录工具调用与产物链接。
- [ ] 回滚：`POST /agent-runs/{id}:rollback`（best-effort），至少覆盖“撤销最近一次 apply 的字段变更/软删除恢复”（范围可控、策略可控）。

#### A5. 最小任务域（可被 agent 操作）

- [ ] Project/List：创建/更新/排序（写入走 ChangeSet）。
- [ ] Task：创建/读取/更新/软删除（title/description/status/priority/tags/due/start/estimate/version）。
- [ ] 查询：按 project、状态、due 范围检索（MVP 不要求复杂视图）。

#### A6. 人类介入入口（UI 或 API）

- [ ] Approvals：列表/详情（diff）/approve/reject。
- [ ] Agent Runs：列表/详情（日志/产物）/回滚入口。

### 8.2 阶段 B：个人效率体验（P1，逐步接近 TickTick）

#### B1. 收件箱与快速捕获

- [ ] Inbox：统一入口；批量操作；AI 提案批处理（变更仍走 ChangeSet）。
- [ ] 快速捕获：分享菜单/全局快捷键/语音入口（形态可后续扩展）。
- [ ] 视图：List、Today、Upcoming（基础规则）。

#### B2. 重复任务（RRULE）+ 实例（TaskInstance）

- [ ] 支持 RRULE 存储与解析（RFC 5545 子集，先覆盖常见规则）。
- [ ] 实例展开：生成 TaskInstance 并支持单次修改与跳过。
- [ ] UI：展示重复规则；对单次例外做可视化提示。

验收：

- 跨时区与夏令时变更情况下，重复任务不会“漂移”到错误日期（必须有自动化测试覆盖）。

#### B3. 提醒与通知（可靠性优先）

- [ ] Reminder：绝对时间提醒；相对 due 的提醒（可选）。
- [ ] 投递通道：至少应用内 + push（APNs/FCM）；邮件后续。
- [ ] 去重与回执：每次投递生成确定性通知 ID；客户端 ACK 回执。
- [ ] 重试：指数退避；失败进入死信并可观测。

验收：

- 提醒投递成功率、去重率、回执覆盖率可被监控（指标必须落地）。

#### B4. 排程与时间块（TimeBlock）

- [ ] TimeBlock：创建/移动/关联任务；基础工作时间与不可用时间。
- [ ] agent 排期：规划一天/一周以 ChangeSet 提案形式产出（可审批后应用）。

#### B5. 搜索与上下文卡

- [ ] 全文检索：标题/描述（MVP），后续扩展评论/附件。
- [ ] 上下文卡：links/attachments/验收标准等结构化字段（最小形态）。

### 8.3 阶段 C：跨客户端互通 + Local-first（P2）

#### C1. CalDAV VTODO Gateway（读/写基线）

- [ ] 支持 CalDAV 账户配置与凭证管理（token 或 app-specific password）。
- [ ] VTODO 映射：UID/SUMMARY/DESCRIPTION/STATUS/DTSTART/DUE/RRULE/CATEGORIES/PRIORITY。
- [ ] 并发：ETag + If-Match；冲突返回标准错误。
- [ ] 写入治理：CalDAV 写入也必须进入 ChangeSet/Policy/Audit 流水线（actor=integration）。
- [ ] 能力文档：公开“支持字段/降级规则/限制”。

验收：

- 第三方 CalDAV 客户端创建/修改任务后，第一方客户端与原生 API 立刻可见且一致。

#### C2. 导入/导出

- [ ] 导出 ICS（VTODO）作为互通基线。
- [ ] 导出 JSON 作为全保真备份（包含时间块、依赖、审计引用等）。
- [ ] 导入：支持从 ICS/JSON 导入（冲突与去重规则明确）。

#### C3. 离线同步协议（Sync Engine）+ 客户端本地 DB 参考实现

- [ ] 增量拉取：cursor-based change feed（按 workspace）。
- [ ] 批量推送：包含 idempotency keys；服务端返回逐条结果。
- [ ] 冲突：字段级合并 + 关键字段冲突提示（MVP）。

验收：

- 断网编辑后恢复网络，能在可预期规则下完成同步，并且冲突可解释。

### 8.4 阶段 D：团队协作 + 高级自动化（P3）

#### D1. Workspaces + 成员与权限（RBAC 起步）

- [ ] Workspace：创建/邀请/移除成员；角色：Owner/Admin/Member/Guest（可调整）。
- [ ] Project/List 共享：按项目授权。
- [ ] 任务分配：assignee + watchers。
- [ ] 活动流：展示谁改了什么（来源于 AuditEvent）。

#### D2. 评论、附件与上下文增强

- [ ] Comment：任务内讨论；提及（可选）。
- [ ] Attachment/Link：对象存储；权限继承；下载审计（可选）。
- [ ] 上下文卡增强：决策记录、验收标准模板化（可选）。

#### D3. 依赖与阻塞 + 实时更新

- [ ] Dependency：blocks/blocked_by；环检测。
- [ ] 阻塞可视化：任务被阻塞时提示，支持订阅 blocked/unblocked 事件。
- [ ] SSE/WS：项目级订阅；必要时做权限过滤。

#### D4. 高级审批、工作流与 agent 自动化

- [ ] 高级审批：群组审批人、升级、TTL、审批 SLA。
- [ ] Workflow Engine：触发器/条件/动作；支持 agent step（受策略约束）。
- [ ] 向量检索：面向 AI 的检索增强；租户隔离。
- [ ] 回滚增强：更强的回滚点、模拟执行（dry-run）覆盖更多语义操作。

## 9. 互通性 PRD 细化（CalDAV）

### 9.1 能力边界与降级策略

- 原则：内部模型为权威；CalDAV 是兼容表面。
- TimeBlock、复杂依赖、AI 元数据等超出 VTODO 能力的内容：
  - 默认不强行写回第三方客户端；
  - 通过原生 API 全保真；
  - 如需写回，使用 `X-APP-*` 扩展字段，但必须假设第三方会丢弃。

### 9.2 字段映射（必须文档化并测试）

- UID <-> task_id
- SUMMARY <-> title
- DESCRIPTION <-> description（纯文本）
- STATUS/COMPLETED/PERCENT-COMPLETE <-> status/completion
- DTSTART/DUE <-> start_at/due_at
- RRULE/EXDATE/RDATE <-> recurrence/task_instances
- CATEGORIES <-> tags（转义与大小写规范化）
- PRIORITY <-> priority（定义映射表）
- RELATED-TO <-> dependencies/parent（尽力而为）

### 9.3 冲突与并发

- CalDAV 更新必须要求客户端携带 If-Match（ETag）。
- 发生冲突时：
  - 返回明确冲突错误；
  - 提供获取最新资源的提示；
  - 原生 API 与 CalDAV 的冲突策略必须一致且可解释。

## 10. Agent-First PRD 细化（安全的 AI 执行）

### 10.1 安全模型

- Agent 以 principal 身份访问系统，具备最小权限 scopes。
- Policy Engine 在服务端对每个 ChangeSet 做决策：ALLOW / REQUIRE_APPROVAL / DENY。
- 默认交互：agent 先 propose，再由人类审批（可配置低风险自动 apply）。

### 10.2 ChangeSet 语义操作（operation）规范

- operation 必须是“语义动作”，而不是随意 patch：
  - create_task / update_task / soft_delete_task
  - set_due / set_start / set_priority / set_tags
  - create_timeblock / move_timeblock
  - set_dependency
- operation 必须可验证、可幂等、可审计。
- 服务端负责生成 computed_diff（便于审批与审计一致）。

### 10.3 API（最小集合）

- 读取：`GET /tasks`、`GET /tasks/{id}`、`GET /projects`
- 实时：`GET /events`（SSE，支持按 workspace/project 过滤）
- 提案：`POST /changesets:propose`（`dry_run=true`）
- 审批：`POST /approvals/{id}:approve` / `:reject`
- 应用：`POST /changesets/{id}:apply`（或审批通过后自动 apply）
- 回滚：`POST /agent-runs/{id}:rollback`（尽力而为，范围受限）

### 10.4 需要审批的默认高风险动作（可配置）

- 删除任务（soft delete/hard delete）
- 批量修改截止时间
- 跨清单移动（尤其跨 workspace）
- 批量修改 assignee（团队阶段）
- 向外部系统发送通知/消息（集成动作）

## 11. 同步与离线 PRD 细化（Local-first）

### 11.1 同步协议要点

- 增量拉取：cursor-based change feed（按 workspace，按 actor 权限过滤）。
- 推送：批量提交变更（带 idempotency_key 与 expected_version）。
- 服务端返回逐条结果（成功/冲突/被策略阻止/需要审批）。

### 11.2 冲突策略（MVP）

- 字段级合并：对不重叠字段自动合并。
- 关键字段冲突提示：title/due/start/status 等重叠编辑提示冲突并要求用户选择。
- 避免仅使用全局 LWW。

## 12. 非功能性需求（NFR）

### 12.1 安全与隐私

- 多租户隔离：查询、索引、缓存、对象存储前缀都必须隔离。
- 加密：传输 TLS；静态加密（DB + 对象存储）。
- 审计：所有写入必须产生 AuditEvent；支持导出与保留策略。
- 删除策略：默认软删除；硬删除为特权操作并记录审计；定义保留窗口。
- agent 护栏：动作白名单、只读模式、dry-run 模式、限流与紧急停用。

### 12.2 可靠性与性能

- 通知投递：可重试、可去重、可回执；具备可观测指标。
- API：P95 延迟与错误率目标（需在技术方案中量化）。
- 同步：大批量任务下仍可增量拉取；避免全量刷新。

### 12.3 可观测性与运维

- 结构化日志必须包含：request_id、actor_id、agent_run_id、changeset_id。
- 指标：API、同步、通知、CalDAV、审批、agent_run 成功率。
- 链路追踪：OpenTelemetry。
- 管理工具：重放 webhook、查看 changeset、吊销 token、审计查询、导出。
- 备份与恢复演练：DB + 对象存储。

## 13. 验收标准（DoD）

### 13.1 互通一致性

- 原生客户端创建任务、CalDAV 客户端创建任务、agent 通过 ChangeSet 创建任务：
  - 三者在各端可见且一致；
  - 变更均可追溯到 actor 与 audit。

### 13.2 Agent-first 写入治理

- 任意写入（人类/集成/CalDAV/agent）均通过 `ChangeSet -> Policy ->（可选 Approval）-> Apply` 流水线执行。
- 需要审批的变更在审批前不落库。
- apply 后必须生成 AuditEvent，并发布 changeset/task/agent_run 等关键事件。

### 13.3 agent 高风险删除治理

- agent 发起删除：
  - 必须生成 ChangeSet 提案；
  - 未审批前不落库；
  - 审批通过后应用并产生完整审计；
  - 在保留窗口内可恢复（软删除恢复）。

### 13.4 离线与冲突

- 离线编辑后恢复网络：
  - 同步成功或给出结构化冲突；
  - 冲突规则可解释且可复现。

### 13.5 通知可靠性

- 提醒投递在跨时区与重试情况下：
  - 不重复投递（或重复率在可接受范围）；
  - 回执链路可用；
  - 失败可观测、可追踪。

## 14. 里程碑建议（可在项目管理中拆解）

- M0：Agent-first 基座（IAM + ChangeSet/Approval/Policy + Audit + Events + AgentRun）+ 最小任务域可用。
- M1：人类介入入口（Approvals/AgentRuns）可用；写入全量走 ChangeSet 流水线并可追溯。
- M2：个人效率体验（Inbox/List/Today/Upcoming + 重复 + 提醒）达到可日用。
- M3：CalDAV Gateway（读/写基线）互通稳定 + 能力文档/导入导出。
- M4：离线同步（增量拉取/批量推送/冲突提示）达到可用体验。
- M5：团队协作 + 高级自动化（Workspaces/RBAC/依赖/工作流/高级审批）按优先级逐步上线。

## 15. 风险与对策

- CalDAV 语义不一致导致的数据丢失风险：
  - 对策：能力文档 + 降级策略 + 全保真 JSON 备份。
- 重复任务与时区/夏令时复杂度：
  - 对策：采用成熟 RRULE 解析库 + 全套跨时区测试用例。
- 通知投递可靠性：
  - 对策：去重键、回执、重试、死信、可观测指标。
- agent 误操作与越权：
  - 对策：最小权限 scopes + Policy Engine + 默认审批 + 审计与回滚。
- 离线同步冲突难以解释：
  - 对策：字段级合并 + 关键字段冲突显式提示 + 可重放变更日志（后续）。

## 16. 待确认问题（Open Questions）

- 是否强制所有写入（包括人类 UI）都走 ChangeSet 流水线？如果允许旁路写入，如何保证审计/事件/审批一致性？
- 部署形态：仅 SaaS，还是支持自托管（会显著影响鉴权、运维与升级策略）？
- 是否需要端到端加密（E2EE）？如果需要，CalDAV/搜索/agent 能力会受限，需提前取舍。
- TimeBlock 是否要通过 CalDAV 暴露（VTODO 无原生 timeboxing 语义）？
- 审批策略默认值：低风险自动 apply 是否允许？是否区分个人与团队 workspace？
- 删除保留窗口默认值（例如 30/90 天）与硬删除流程。
- 工作区层级：是否需要 Team/Space 的中间层（超出 TickTick 的清单层级）？
