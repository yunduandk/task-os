# PRD 未完成功能清单

生成日期：2026-02-15
基于：PRD.zh-CN.md v0.2

---

## 阶段 A：Agent-First Core（P0）

### A1. 身份与权限（IAM + Agent Principal + Scopes）

- [x] 用户与工作区：基础登录/会话
- [x] Agent Principal：OAuth client credentials / PAT
- [x] Scopes：按 workspace/list/动作类别
- [ ] **Token 生命周期管理 UI**：创建、吊销、轮换的前端界面
- [x] **API Token 管理端点**：`GET /tokens`, `DELETE /tokens/:id`

### A2. ChangeSet/Approval/Policy

- [x] `POST /changesets:propose`（含 dry_run）
- [x] `POST /changesets/{id}:apply`（幂等 + 乐观并发）
- [x] Approval：approve/reject + 理由
- [x] Policy 默认规则
- [x] Soft delete / Hard delete

### A3. 审计与事件

- [x] AuditEvent：before/after/actor/correlation_id
- [x] 事件流：`GET /events`（SSE）
- [x] Outbox：DB outbox 已实现
- [x] **审计日志查询 API**：`GET /audit-events`（按时间/actor/resource 过滤）
- [x] **审计日志导出功能**

### A4. AgentRun

- [x] AgentRun：started/succeeded/failed
- [x] 回滚：`POST /agent-runs/{id}:rollback`
- [x] 工具调用与产物记录
- [x] **AgentRun 工具调用详情 API**：`GET /agent-runs/:id/tool-calls`
- [x] **回滚模拟（dry-run）**：`POST /agent-runs/{id}:rollback?dry_run=true`

### A5. 最小任务域

- [x] Project/List CRUD
- [x] Task CRUD
- [x] 查询：按 project/状态/due 范围

### A6. 人类介入入口（UI）

- [x] Approvals 列表/详情/approve/reject
- [x] Agent Runs 列表/详情/回滚入口
- [x] **Approvals 批量操作**：批量 approve/reject
- [ ] **Approvals 筛选增强**：按 actorType/riskScore/时间范围筛选

---

## 阶段 B：个人效率体验（P1）

### B1. 收件箱与快速捕获

- [x] Inbox 建模
- [x] 批量操作
- [ ] **AI 快速捕获提案**：自然语言解析 -> ChangeSet 提案
- [ ] **全局快捷键捕获**：桌面端快捷键
- [ ] **分享菜单捕获**：移动端分享到 Inbox
- [ ] **语音捕获入口**：语音转文字 -> Inbox Item

### B2. 重复任务（RRULE）+ 实例

- [x] RRULE 存储与解析
- [x] TaskInstance 展开
- [x] 单次修改与跳过
- [x] 时区/夏令时测试覆盖
- [ ] **RRULE 例外 UI 增强**：可视化跳过/修改的实例
- [ ] **RRULE 高级规则**：BYDAY/BYMONTH/BYSETPOS 等更多规则

### B3. 提醒与通知

- [x] Reminder：绝对/相对提醒
- [x] Push：APNs/FCM
- [x] 去重与回执
- [x] 重试与死信
- [x] **邮件通知通道**：SMTP 邮件发送
- [x] **通知偏好细化**：按事件类型开关（task.due/approval.created 等）
- [ ] **通知聚合**：相同类型通知合并

### B4. 排程与时间块（TimeBlock）

- [x] TimeBlock CRUD
- [x] agent 排期：规划一天/一周
- [x] 工作时间与不可用时间（planning_preferences/unavailable_times）
- [ ] **TimeBlock 拖拽调整**：前端拖拽修改时间
- [ ] **TimeBlock 冲突检测**：重叠时间块警告

### B5. 搜索与上下文卡

- [x] 全文检索：标题/描述
- [x] 上下文卡：links/attachments
- [x] 向量检索：`GET /search/similar`
- [ ] **搜索结果高亮**：匹配词高亮显示
- [ ] **搜索建议/自动补全**
- [ ] **上下文卡模板**：验收标准/决策记录模板

---

## 阶段 C：跨客户端互通 + Local-first（P2）

### C1. CalDAV VTODO Gateway

- [x] CalDAV 账户配置
- [x] VTODO 映射（核心字段）
- [x] ETag + If-Match 并发
- [x] 写入治理（actor=integration）
- [ ] **CalDAV 能力文档页面**：Settings 中展示支持字段/降级规则
- [ ] **CalDAV 同步状态 UI**：上次同步时间/错误提示
- [ ] **CalDAV 手动同步触发**

### C2. 导入/导出

- [x] 导出 ICS
- [x] 导出 JSON
- [x] 导入 ICS/JSON
- [ ] **导入预览**：导入前展示将要创建的内容
- [ ] **导入冲突策略 UI**：跳过/覆盖/合并选择
- [ ] **增量导出**：按时间范围/标签导出

### C3. 离线同步协议

- [x] 增量拉取：cursor-based
- [x] 批量推送：idempotency + expected_version
- [x] 冲突检测与提示
- [x] IndexedDB 参考实现
- [ ] **离线指示器 UI**：在线/离线/同步中状态
- [ ] **冲突解决 UI 增强**：字段级 diff 展示
- [ ] **同步队列可视化**：待推送/待拉取数量

---

## 阶段 D：团队协作 + 高级自动化（P3）

### D1. Workspaces + 成员与权限

- [x] Workspace 成员管理
- [x] 角色：Owner/Admin/Member/Guest
- [x] Project/List 共享
- [x] 任务分配：assignee + watchers
- [ ] **活动流 UI**：谁改了什么的时间线展示
- [ ] **成员权限矩阵可视化**
- [ ] **邀请链接/邮件邀请**

### D2. 评论、附件与上下文增强

- [x] Comment：任务内讨论
- [x] Attachment：对象存储
- [x] **@提及**：评论中提及用户并通知
- [ ] **附件预览**：图片/PDF 在线预览
- [ ] **附件上传进度条**
- [ ] **下载审计日志**（可选）

### D3. 依赖与阻塞 + 实时更新

- [x] Dependency：blocks/blocked_by
- [x] 环检测
- [x] blocked/unblocked 事件
- [ ] **阻塞可视化增强**：依赖关系图
- [ ] **阻塞提醒通知**：被阻塞任务的高优先级提醒
- [ ] **SSE 权限过滤**：按 list 权限过滤事件

### D4. 高级审批、工作流与 agent 自动化

- [x] 高级审批：TTL/SLA/升级
- [x] Workflow Engine：触发器/条件/动作
- [x] 向量检索
- [x] 回滚增强（覆盖更多操作）
- [ ] **Workflow UI**：可视化创建/管理工作流
- [ ] **Workflow 模板**：预设常用工作流模板
- [ ] **高级审批群组**：多审批人规则（任一/全部/顺序）
- [x] **Webhook 重放工具**：管理端手动重发
- [x] **Webhook 签名验证文档**

---

## NFR（非功能性需求）

### 安全与隐私

- [x] 多租户隔离
- [ ] **静态加密配置**：DB TDE/对象存储加密验证
- [ ] **审计保留策略**：自动清理过期审计日志
- [ ] **紧急停用开关**：全局禁用 agent 写入
- [ ] **速率限制**：API 限流（per user/workspace）

### 可靠性与性能

- [ ] **API P95 延迟监控**
- [ ] **错误率告警**
- [ ] **性能基准测试**：大批量任务下的查询/同步性能

### 可观测性与运维

- [x] 结构化日志（request_id/actor_id/changeset_id）
- [x] 指标埋点
- [ ] **OpenTelemetry 链路追踪**
- [ ] **管理工具**：
  - [ ] Changeset 查看器
  - [ ] Token 管理
  - [ ] 审计查询界面
  - [ ] Webhook 重放
- [ ] **备份与恢复演练**

---

## 横切需求

### 文档

- [ ] **OpenAPI 文档**：自动生成 API 文档
- [ ] **Agent 工具文档**：语义操作/审批策略/幂等/错误模型
- [ ] **客户端集成指南**：错误处理/同步/离线

### UI/UX

- [ ] **Board View**：看板视图（按状态/优先级/标签分组）
- [ ] **拖拽排序增强**：跨 list 拖拽
- [ ] **键盘快捷键**：全局快捷键支持
- [ ] **深色模式**
- [ ] **国际化（i18n）**

### 可选模块（P2+）

- [ ] **四象限视图**：按紧急/重要分组
- [ ] **番茄钟/专注模式**：focus_sessions 已建表，需 UI
- [ ] **习惯打卡**：habits/habit_entries 已建表，需完整实现
- [ ] **倒数纪念日**：anniversaries 已建表，需完整实现

---

## 优先级建议

### P0（立即需要）

1. ~~Token 管理 API/UI~~ (API 已完成，UI 待实现)
2. ~~审计日志查询 API~~ (已完成)
3. ~~OpenAPI 文档~~ (已完成)
4. 离线指示器 UI

### P1（短期）

1. AI 快速捕获提案
2. ~~邮件通知通道~~ (已完成)
3. 活动流 UI
4. ~~@提及功能~~ (已完成)
5. Workflow UI

### P2（中期）

1. CalDAV 能力文档页面
2. 冲突解决 UI 增强
3. 备份与恢复演练
4. Board View
5. 深色模式

### P3（长期）

1. 可选模块（四象限/番茄钟/习惯/纪念日）
2. 管理工具完整实现
3. 国际化
4. OpenTelemetry 链路追踪
