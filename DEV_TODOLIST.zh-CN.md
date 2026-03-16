# 开发 TODO List：Agent 优先、跨客户端互通、人与 AI 协作的任务管理操作系统（参考 TickTick）

生成日期：2026-02-13

参考文档：
- ARCHITECTURE_CHECKLIST.zh-CN.md
- PRD.zh-CN.md
- UI_SPEC.zh-CN.md

---

## 里程碑（Milestones）

- [ ] M0：Agent-first 基座可跑通（IAM + ChangeSet/Policy/Approval + Audit + Events + AgentRun + 最小任务域）
- [ ] M1：人类介入入口可用（Approvals/AgentRuns UI）+ 写入 100% 走流水线可追溯
- [ ] M2：个人效率可日用（Inbox/Today/Upcoming + 重复 + 提醒）
- [ ] M3：CalDAV 互通稳定（读写基线 + 能力文档 + 导入导出）
- [ ] M4：离线同步可用（增量拉取/批量推送/冲突提示 + 本地 DB 参考实现）
- [ ] M5：团队协作与高级自动化（RBAC/共享/依赖/工作流/高级审批/向量检索）

---

## 0) 启动与对齐（先做，减少返工）

- [ ] 决策：是否强制“人类 UI 写入”也一律走 ChangeSet（建议强制，避免旁路）
- [ ] 决策：部署形态（仅 SaaS vs 支持自托管）与对应鉴权/运维边界
- [ ] 决策：低风险操作是否允许自动 apply；是否允许“自审批”；默认审批策略
- [ ] 决策：删除保留窗口（例如 30/90 天）与 hard delete 流程
- [ ] 决策：TimeBlock 是否需要/可能通过 CalDAV 暴露（默认不暴露）
- [ ] 决策：工作区层级是否只到 List/Project，是否需要 Space/Team 中间层
- [ ] 输出：领域事件命名规范与最小事件集（task/changeset/approval/agent_run/dependency）
- [ ] 输出：错误模型规范（冲突、策略拒绝、需要审批、校验错误、权限缺失）
- [ ] 输出：语义 operation 规范（允许的动作白名单、幂等要求、可审计字段）
- [ ] 输出：NFR 量化目标草案（API P95、同步/提醒成功率目标、保留策略）

---

## A) 阶段 A（P0）Agent-First Core

### A1) 数据平面与核心实体

- [ ] 建库：Postgres 作为权威库（多租户字段 workspace_id 贯穿所有表）
- [ ] 建表：Workspace/User/Session（或 OAuth）基础身份模型
- [ ] 建表：AgentPrincipal/Token（PAT 或 client-credentials 至少一种）+ scopes（workspace/list/action）
- [ ] 建表：Project/List、Task（含 version、deleted_at、基础索引）
- [ ] 建表：ChangeSet（含 idempotency_key、operations、computed_diff、risk_score、policy_decision、status）
- [ ] 建表：Approval（approvers/decision/reason/TTL 预留字段）
- [ ] 建表：AuditEvent/Activity（actor_type/actor_id/run_id/changeset_id + before/after 或 patch）
- [ ] 建表：Outbox（DB-driven outbox，支持重放与追踪）
- [ ] 建表：AgentRun（plan/tool_calls/artifacts/status + 关联 changeset）

### A2) IAM + Actor 贯穿

- [ ] API：统一认证与 actor 解析（human/agent/integration/system）并贯穿日志/审计/事件
- [ ] Scopes：按 workspace、project/list、动作类别（read/write/delete/notify/export）
- [ ] Token：创建、吊销、轮换（最小能力）

### A3) ChangeSet/Policy/Approval/Apply（写入统一入口）

- [x] API：GET /projects、GET /tasks、GET /tasks/{id}（最小查询+分页/过滤）
- [x] API：POST /changesets:propose（支持 dry_run=true，服务端生成 computed diff）
- [x] API：Policy Engine v1（ALLOW / REQUIRE_APPROVAL / DENY）+ 可解释原因（命中规则、缺少 scope）
- [x] API：POST /approvals/{id}:approve / :reject（可选强制理由）
- [x] API：POST /changesets/{id}:apply（幂等、乐观并发、事务内写入业务数据 + outbox + audit）
- [x] 规则：所有写入（人类/agent/集成/CalDAV 未来接入）必须走 ChangeSet 流水线（CRUD 仅做薄封装）
- [x] 幂等：按 idempotency_key + actor + scope 存储幂等结果并文档化重试语义
- [x] 并发：Task 等实体实现 version/ETag 并在 apply 时校验 expected_version 或 If-Match
- [x] 删除：soft delete 默认；hard delete 仅特权并强审计

### A4) 审计、事件与可观测

- [x] 审计：所有 apply 必须写 AuditEvent，且可按 request_id/run_id/changeset_id 串起链路
- [x] 事件：SSE GET /events（changeset/approval/task/agent_run/timeblock/notification 等；支持 `types` 过滤）
- [x] Outbox worker：可靠发布（已做：push consumer 游标表 + outbox 消费 worker + push delivery 重试/死信）
- [x] 可观测：结构化日志字段齐全（request_id/actor_id/agent_run_id/changeset_id）+ 指标埋点（`GET /metrics` JSON）

### A5) AgentRun 与回滚（最小集）

- [ ] AgentRun：记录 propose/apply 的关联关系；记录 tool call（先用占位结构也可）
- [ ] 回滚 v0：POST /agent-runs/{id}:rollback（best-effort，先覆盖字段更新撤销/软删除恢复；同样走策略与审计）

### A6) 文档

- [ ] 文档：原生 API OpenAPI
- [ ] 文档：agent 工具文档（语义操作/审批策略/幂等/错误模型）

---

## A-UI) 阶段 A（P0）必须交付 UI（桌面端优先，Web 复用）

- [x] 框架：三栏布局（Rail/Sidebar/Canvas/Inspector）与模块路由（Inbox/Approvals/AgentRuns/Today/Upcoming/Lists/Search/Settings）
- [x] 通用：Toast/Banner（已应用/待审批/被拒绝）+ Policy 原因展示（原因+影响+下一步）
- [x] 组件：Task Row/Card（checkbox/title/due/start/priority/tags/source badge）
- [x] 组件：Task Inspector（时间区/关系区/上下文区/Activity 区，必须显示 actor+changeset_id/run_id）
- [x] 组件：ChangeSet Diff Viewer（摘要/操作列表/高风险高亮/可展开原始 operations）
- [x] 页面：Approvals 列表（筛选：状态/风险/actor 类型）+ 详情（diff + approve/reject + 理由）
- [x] 页面：Agent Runs 列表（running/succeeded/failed/rolled_back）+ 详情（plan/tool calls/artifacts/关联 changesets/回滚）
- [x] 页面：Lists/Projects（创建/拖拽排序/计数占位）+ List View（最小任务 CRUD，批量操作先做预览占位）
- [x] 设置：账号基础页 + Token/Scopes（如对开发者开放）+ 基础外观占位
- [x] 实时：订阅 SSE 并驱动 UI 更新（审批 badge、任务变更、运行状态）

---

## A-测试) 阶段 A（P0）测试与验收

- [x] 集成测试：REQUIRE_APPROVAL 在审批前不会落库
- [x] 集成测试：apply 幂等（重复 apply 返回同结果且不产生重复事件/审计）
- [x] 集成测试：乐观并发冲突返回结构化错误（可被客户端解释）
- [x] 集成测试：事件流可重建关键时间线（至少到 changeset 粒度）
- [x] E2E：从 UI 完成一次提案 -> 审批 -> 应用 -> 审计可追溯

---

## B) 阶段 B（P1）个人效率体验（对齐 TickTick 式清单）

- [x] Inbox：建模（draft task 或独立 InboxItem）+ 来源字段（human/clipper/integration/agent）
- [x] Inbox UI：快速捕获（自然语言输入）+ 一键整理（生成 ChangeSet）+ 批量处理（多选生成批量 ChangeSet）
- [x] Smart Lists：所有/今天/明天/最近7天/收集箱/已完成/垃圾桶 等查询与 Sidebar 展示策略（显示/隐藏/有内容时显示）
- [x] Today：今日任务分区（计划/逾期）+ 快速改期（高风险批量改期走预览+审批）
- [x] Upcoming：按日/周分组 + drag 改期（策略门禁）
- [x] Board View：分组列（状态/优先级/标签/自定义分区）+ 拖拽跨列生成语义操作
- [x] Search：全文检索（先标题/描述）+ 结果分组（任务/清单/审批/运行记录）
- [x] Trash：软删除任务列表 + 恢复（必须走 ChangeSet 并产生审计/事件）
- [x] RRULE：重复规则存储与解析（覆盖常见规则）+ TaskInstance 展开
- [x] RRULE 例外：跳过本次/仅修改本次/修改后续（服务端语义与 UI 一致）
- [x] 时区测试套件：重复任务跨时区/夏令时不漂移（必须自动化）
- [x] Reminder：绝对提醒 + 相对提醒（相对 due）+ 去重键/回执/重试/死信
- [x] Push：接入（已做：PushDevice 注册 + 自动 reminders 调度 + PushDelivery 记录；支持 dev provider / FCM(legacy) / APNs；ACK 仍通过 `notification.ack` 走流水线）
- [x] 通知设置：默认提醒/勿扰时段/通道开关/关键事件通知（审批请求、审批结果、agent 失败、同步失败）
- [x] TimeBlock：已实现 MVP（`time_blocks` + `timeblock.*` + `GET /timeblocks` + Today 时间轴拖拽）；Calendar 月/周/日视图已做（周/日时间轴支持按落点精确放置；拖拽任务到时间轴可创建 TimeBlock）
- [x] agent 排期：规划今天/本周的提案输出（TimeBlocks + 调整排序/时间）并走审批（已做：Plan Today + Plan Week（含审批流）；未做：偏好模板/不可用时间建模）
- [x] 上下文卡：links/attachments 元数据最小集 + 在 Task Inspector 展示
- [ ] 可选模块（按定位选做）：四象限/番茄专注/习惯/倒数纪念日（都必须走 ChangeSet 且可审计）

---

## C) 阶段 C（P2）跨客户端互通 + Local-first

- [x] CalDAV Gateway：VTODO 读写基线（UID/SUMMARY/DESCRIPTION/STATUS/DTSTART/DUE/RRULE/CATEGORIES/PRIORITY）
- [x] CalDAV 写入治理：所有 CalDAV 写入进入 ChangeSet/Policy/Approval/Audit（actor=integration）
- [x] CalDAV 并发：ETag + If-Match 强制；冲突返回可解释错误
- [x] CalDAV 降级策略：明确不支持项（TimeBlock/复杂依赖/AI 元数据等）+ X-APP-* 扩展字段可能丢失假设
- [x] CalDAV 能力文档：支持字段/降级行为/已知限制（对外可查）
- [x] UI：设置页 CalDAV 连接（测试连接/同步范围/冲突策略说明/能力说明入口）
- [x] 导出：ICS（VTODO）导出 + JSON 全保真导出（含审计引用/时间块等）（MVP）
- [x] 导入：ICS/JSON 导入（去重与冲突规则明确、权限控制）（MVP：JSON 导入已限制 owner；去重/合并仍可继续细化）
- [x] Sync API：cursor 增量拉取（按 workspace、按权限过滤）
- [x] Sync API：批量推送（语义操作 + idempotency_key + expected_version）逐条返回结果
- [x] 客户端本地 DB 参考实现（IndexedDB）：离线写入记录为语义操作日志，上线后提交为 ChangeSet
- [x] 冲突策略 MVP：expectedVersion 冲突检测 + rebase expectedVersion 重试
- [x] 冲突 UI：冲突列表 + rebase/retry + discard（MVP）
- [x] 同步状态组件：在线已同步/离线/同步中/同步失败（失败原因+重试）（MVP）

---

## D) 阶段 D（P3）团队协作 + 高级自动化

- [x] Workspace 成员管理：邀请/移除/角色（Owner/Admin/Member/Guest）+ 角色权限说明
- [x] Project/List 共享：按项目授权 + UI 可视化（共享状态标识）
- [x] 任务协作：assignee/watchers + 指派事件与通知
- [x] 评论：Comment +（可选）@提及；写入同样走 ChangeSet 并审计
- [x] 附件：S3 兼容对象存储 + 权限继承 +（可选）下载审计
- [x] 依赖：Dependency（blocks/blocked_by）+ 环检测 + blocked/unblocked 事件 + UI 提示
- [ ] 高级审批：群组审批人/升级/TTL/SLA + 策略配置 UI
- [ ] Workflow Engine：触发器/条件/动作 + 支持 agent step（受策略约束）+ 护栏（限流/递归检测/紧急停用）
- [ ] Webhook：事件订阅（签名/重试/重放）+ 管理端工具
- [ ] 向量检索：embeddings 生成 + 租户隔离 + 检索 API（先用于 agent）
- [ ] 回滚增强：覆盖更多语义操作 + 模拟执行（dry-run）能力扩展

---

## 横切（全阶段持续）

- [ ] 安全：多租户隔离（查询/索引/缓存/对象存储前缀）+ 最小权限 scopes + 限流/配额
- [ ] 合规：PII 处理、数据导出、审计保留策略、删除策略（软删/硬删）落地
- [ ] 可观测：指标（API、同步、通知、CalDAV、审批、agent_run 成功率）、Tracing（OpenTelemetry）、告警与面板
- [ ] 运维：备份与灾备（DB + 对象存储）+ 恢复演练 + 管理工具（吊销 token、审计查询、changeset 查看、webhook 重放）
- [ ] 文档：原生 API OpenAPI、CalDAV 能力说明、agent 工具与语义操作规范、客户端错误处理指南

---

## 全局验收（Definition of Done，落到测试用例）

- [ ] 原生客户端/CalDAV 客户端/agent 创建与修改任务：各端可见且一致、均可追溯到 actor + audit
- [ ] 高风险变更：审批前不落库；审批后 apply 产生完整审计链路与事件
- [ ] 离线编辑后同步：冲突结果确定且可解释、可复现
- [ ] 提醒投递：去重/回执/重试可靠，跨时区用例通过
