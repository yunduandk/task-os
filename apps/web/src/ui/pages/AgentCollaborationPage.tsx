import React, { useEffect, useState } from 'react';
import { api, getApiBase, getToken } from '../../api/client';
import { Modal } from '../../components/Modal';
import { Toast } from '../../hooks/useToasts';
import { isDesktop as isDesktopRuntime } from '../../platform';

type AgentCollaborationPageProps = {
  onSelect: (x: any) => void;
  toast: (t: { kind: Toast['kind']; message: string }) => void;
  event: { id: number; type: string; data: any } | null;
};

export function AgentCollaborationPage(props: AgentCollaborationPageProps) {
  const [agents, setAgents] = useState<any[]>([]);
  const [assignments, setAssignments] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [showCreateAgent, setShowCreateAgent] = useState(false);
  const [newAgentName, setNewAgentName] = useState('');
  const [newAgentDesc, setNewAgentDesc] = useState('');
  const [newAgentWebhook, setNewAgentWebhook] = useState('');
  const [activeTab, setActiveTab] = useState<'agents' | 'assignments' | 'solo' | 'collaborative'>('assignments');
  const [selectedAgent, setSelectedAgent] = useState<any>(null);
  const [showApiKey, setShowApiKey] = useState<string | null>(null);

  const apiBase = getApiBase();
  const authHeaders = (): Record<string, string> => {
    if (!isDesktopRuntime()) return {};
    const token = getToken();
    return token && token !== 'cookie-auth' ? { authorization: `Bearer ${token}` } : {};
  };

  async function fetchAgents() {
    try {
      const json = await api.agents({ limit: 200 });
      setAgents(json.agents ?? []);
    } catch (e: any) {
      setAgents([]);
      props.toast({ kind: 'error', message: e?.error?.message ?? '加载 Agent 失败' });
    }
  }

  async function fetchAssignments() {
    try {
      const json = await api.agentAssignments({ limit: 200 });
      setAssignments(json.assignments ?? []);
    } catch (e: any) {
      setAssignments([]);
      props.toast({ kind: 'error', message: e?.error?.message ?? '加载协同任务失败' });
    }
  }

  useEffect(() => {
    setLoading(true);
    Promise.all([fetchAgents(), fetchAssignments()]).finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    if (!props.event) return;
    if (props.event.type.startsWith('agent.') || props.event.type.startsWith('task.')) {
      fetchAssignments().catch(() => {});
    }
  }, [props.event?.id]);

  async function createAgent() {
    if (!newAgentName.trim()) return;
    const res = await fetch(`${apiBase}/agents`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders()
      },
      credentials: 'include',
      body: JSON.stringify({
        name: newAgentName.trim(),
        description: newAgentDesc.trim(),
        capabilities: ['task_creation', 'task_update', 'status_flow'],
        config: newAgentWebhook
          ? {
              webhook: {
                url: newAgentWebhook,
                events: ['task.assigned', 'task.updated']
              }
            }
          : {}
      })
    });
    if (res.ok) {
      const json = await res.json();
      props.toast({ kind: 'ok', message: `AI Agent "${newAgentName}" 已创建` });
      setShowApiKey(json.api_key);
      setNewAgentName('');
      setNewAgentDesc('');
      setNewAgentWebhook('');
      setShowCreateAgent(false);
      fetchAgents().catch(() => {});
      return;
    }
    let msg = '创建失败';
    try {
      const err = await res.json();
      msg = err?.error?.message ?? msg;
    } catch {
      // ignore
    }
    props.toast({ kind: 'error', message: msg });
  }

  async function updateAgentWebhook(agentId: string, webhookUrl: string) {
    const res = await fetch(`${apiBase}/agents/${agentId}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders()
      },
      credentials: 'include',
      body: JSON.stringify({
        config: {
          webhook: {
            url: webhookUrl,
            events: ['task.assigned', 'task.updated']
          }
        }
      })
    });
    if (res.ok) {
      props.toast({ kind: 'ok', message: 'Webhook 已更新' });
      fetchAgents().catch(() => {});
      return;
    }
    let msg = '更新失败';
    try {
      const err = await res.json();
      msg = err?.error?.message ?? msg;
    } catch {
      // ignore
    }
    props.toast({ kind: 'error', message: msg });
  }

  async function toggleAgentStatus(agentId: string, currentStatus: string) {
    const newStatus = currentStatus === 'active' ? 'paused' : 'active';
    const res = await fetch(`${apiBase}/agents/${agentId}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders()
      },
      credentials: 'include',
      body: JSON.stringify({ status: newStatus })
    });
    if (res.ok) {
      fetchAgents().catch(() => {});
      props.toast({ kind: 'ok', message: `Agent 已${newStatus === 'active' ? '启用' : '暂停'}` });
      return;
    }
    let msg = '更新失败';
    try {
      const err = await res.json();
      msg = err?.error?.message ?? msg;
    } catch {
      // ignore
    }
    props.toast({ kind: 'error', message: msg });
  }

  const soloAssignments = assignments.filter((a) => a.assignment.assignmentType === 'solo');
  const collaborativeAssignments = assignments.filter((a) => a.assignment.assignmentType === 'collaborative');
  const waitingHumanAssignments = assignments.filter((a) => a.assignment.state === 'waiting_human');

  const stateColors: Record<string, string> = {
    pending: '#95a5a6',
    in_progress: '#3498db',
    waiting_human: '#f39c12',
    completed: '#27ae60',
    failed: '#e74c3c'
  };

  const stateLabels: Record<string, string> = {
    pending: '待处理',
    in_progress: '进行中',
    waiting_human: '等待人工',
    completed: '已完成',
    failed: '失败'
  };

  return (
    <div className="page" style={{ overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
      <div className="pageHeader" style={{ flexShrink: 0 }}>
        <div>
          <div className="h1">人机协同</div>
          <div className="muted">AI Agents 任务分配与管理</div>
        </div>
        <div className="actions">
          <button onClick={() => setShowCreateAgent(true)}>+ 创建 AI Agent</button>
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '12px', marginBottom: '16px', flexShrink: 0 }}>
        <div style={{ padding: '16px', background: 'var(--washi-aged)', borderRadius: '12px', border: '1px solid var(--washi-dark)' }}>
          <div style={{ fontSize: '24px', fontWeight: 700, color: 'var(--ink-deep)' }}>{agents.length}</div>
          <div className="muted" style={{ fontSize: '13px' }}>AI Agents</div>
        </div>
        <div style={{ padding: '16px', background: '#e3f2fd', borderRadius: '12px', border: '1px solid #bbdefb' }}>
          <div style={{ fontSize: '24px', fontWeight: 700, color: '#1976d2' }}>{soloAssignments.length}</div>
          <div className="muted" style={{ fontSize: '13px' }}>AI 独立执行</div>
        </div>
        <div style={{ padding: '16px', background: '#fff3e0', borderRadius: '12px', border: '1px solid #ffe0b2' }}>
          <div style={{ fontSize: '24px', fontWeight: 700, color: '#f57c00' }}>{collaborativeAssignments.length}</div>
          <div className="muted" style={{ fontSize: '13px' }}>人机协作</div>
        </div>
        <div
          style={{ padding: '16px', background: '#fce4ec', borderRadius: '12px', border: '1px solid #f8bbd9', cursor: waitingHumanAssignments.length > 0 ? 'pointer' : 'default' }}
          onClick={() => waitingHumanAssignments.length > 0 && setActiveTab('collaborative')}
        >
          <div style={{ fontSize: '24px', fontWeight: 700, color: '#c2185b' }}>{waitingHumanAssignments.length}</div>
          <div className="muted" style={{ fontSize: '13px' }}>需人工介入</div>
        </div>
      </div>

      <div style={{ display: 'flex', gap: '8px', marginBottom: '16px', borderBottom: '1px solid var(--washi-dark)', paddingBottom: '8px', flexShrink: 0 }}>
        {[
          { key: 'assignments', label: '全部任务', count: assignments.length },
          { key: 'solo', label: 'AI 独立', count: soloAssignments.length },
          { key: 'collaborative', label: '人机协作', count: collaborativeAssignments.length },
          { key: 'agents', label: 'Agent 管理', count: agents.length }
        ].map((tab) => (
          <button
            key={tab.key}
            onClick={() => setActiveTab(tab.key as any)}
            style={{
              padding: '8px 16px',
              borderRadius: '8px',
              border: 'none',
              background: activeTab === tab.key ? 'var(--ink-deep)' : 'transparent',
              color: activeTab === tab.key ? 'white' : 'var(--ink-medium)',
              cursor: 'pointer',
              fontSize: '14px',
              display: 'flex',
              alignItems: 'center',
              gap: '6px'
            }}
          >
            {tab.label}
            <span style={{ padding: '2px 6px', borderRadius: '10px', background: activeTab === tab.key ? 'rgba(255,255,255,0.2)' : 'var(--washi-dark)', fontSize: '12px' }}>{tab.count}</span>
          </button>
        ))}
      </div>

      <div style={{ flex: 1, overflow: 'auto' }}>
        {loading ? (
          <div className="empty">加载中...</div>
        ) : activeTab === 'agents' ? (
          <div className="table">
            {agents.map((agent) => (
              <div key={agent.id} className="row" style={{ display: 'grid', gridTemplateColumns: '1fr auto auto auto auto', gap: '16px', alignItems: 'center', cursor: 'pointer' }} onClick={() => setSelectedAgent(agent)}>
                <div>
                  <div style={{ fontWeight: 600, fontSize: '15px' }}>{agent.name}</div>
                  <div className="muted" style={{ fontSize: '13px', marginTop: '4px' }}>{agent.description || '无描述'} · {(agent.capabilities || []).join(', ')}</div>
                </div>
                <div style={{ padding: '4px 12px', borderRadius: '12px', fontSize: '12px', background: agent.status === 'active' ? '#e8f5e9' : '#ffebee', color: agent.status === 'active' ? '#2e7d32' : '#c62828' }}>
                  {agent.status === 'active' ? '运行中' : '已暂停'}
                </div>
                <div style={{ padding: '4px 8px', borderRadius: '4px', fontSize: '12px', background: agent.config?.webhook?.url ? '#e3f2fd' : '#fff3e0', color: agent.config?.webhook?.url ? '#1976d2' : '#f57c00' }}>
                  {agent.config?.webhook?.url ? 'Webhook' : '轮询'}
                </div>
                <div className="muted" style={{ fontSize: '13px' }}>创建于 {new Date(agent.createdAt).toLocaleDateString()}</div>
                <button className="secondary" onClick={(e) => { e.stopPropagation(); toggleAgentStatus(agent.id, agent.status).catch(() => {}); }}>
                  {agent.status === 'active' ? '暂停' : '启用'}
                </button>
              </div>
            ))}
            {agents.length === 0 ? <div className="empty">暂无 AI Agent，点击右上角"创建 AI Agent"开始</div> : null}
          </div>
        ) : (
          <div className="table">
            {(activeTab === 'assignments' ? assignments : activeTab === 'solo' ? soloAssignments : collaborativeAssignments).map(({ assignment, agent, task }) => (
              <div
                key={assignment.id}
                className="row"
                onClick={() => task && props.onSelect(task)}
                style={{ cursor: task ? 'pointer' : 'default', display: 'grid', gridTemplateColumns: '1fr auto auto auto auto', gap: '16px', alignItems: 'center', padding: '12px 16px' }}
              >
                <div>
                  <div style={{ fontWeight: 500, fontSize: '15px' }}>{task?.title || '未知任务'}</div>
                  <div className="muted" style={{ fontSize: '13px', marginTop: '4px' }}>
                    Agent: {agent?.name || '未知'} ·{assignment.assignmentType === 'solo' ? ' AI独立执行' : assignment.assignmentType === 'collaborative' ? ' 人机协作' : ' 待审核'}
                  </div>
                  {assignment.humanFeedback ? (
                    <div style={{ fontSize: '12px', marginTop: '4px', padding: '4px 8px', background: '#fff3e0', borderRadius: '4px', color: '#e65100' }}>
                      反馈: {assignment.humanFeedback}
                    </div>
                  ) : null}
                </div>
                <div style={{ padding: '4px 12px', borderRadius: '12px', fontSize: '12px', background: `${stateColors[assignment.state]}20`, color: stateColors[assignment.state], fontWeight: 500 }}>
                  {stateLabels[assignment.state]}
                </div>
                <div className="muted" style={{ fontSize: '13px' }}>{task?.dueAt ? `截止: ${new Date(task.dueAt).toLocaleDateString()}` : '无截止日期'}</div>
                <div style={{ fontSize: '13px', color: 'var(--ink-faded)' }}>更新于 {new Date(assignment.updatedAt).toLocaleDateString()}</div>
                {assignment.state === 'waiting_human' ? (
                  <button className="primary" onClick={(e) => { e.stopPropagation(); if (task) props.onSelect(task); }}>
                    审核
                  </button>
                ) : null}
              </div>
            ))}
            {((activeTab === 'assignments' && assignments.length === 0) || (activeTab === 'solo' && soloAssignments.length === 0) || (activeTab === 'collaborative' && collaborativeAssignments.length === 0)) ? (
              <div className="empty">
                {activeTab === 'assignments' ? '暂无 AI 任务分配' : activeTab === 'solo' ? '暂无 AI 独立执行任务' : '暂无人机协作任务'}
              </div>
            ) : null}
          </div>
        )}
      </div>

      {showCreateAgent ? (
        <Modal title="创建 AI Agent" onClose={() => setShowCreateAgent(false)} actions={<><button className="secondary" onClick={() => setShowCreateAgent(false)}>取消</button><button onClick={() => createAgent().catch(() => {})}>创建</button></>}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <div>
              <label style={{ display: 'block', marginBottom: '8px', fontSize: '14px' }}>名称</label>
              <input value={newAgentName} onChange={(e) => setNewAgentName(e.target.value)} placeholder="如：文档整理助手" style={{ width: '100%' }} />
            </div>
            <div>
              <label style={{ display: 'block', marginBottom: '8px', fontSize: '14px' }}>描述</label>
              <textarea value={newAgentDesc} onChange={(e) => setNewAgentDesc(e.target.value)} placeholder="描述这个 Agent 的职责和能力..." rows={3} style={{ width: '100%' }} />
            </div>
            <div>
              <label style={{ display: 'block', marginBottom: '8px', fontSize: '14px' }}>Webhook URL (可选)</label>
              <input value={newAgentWebhook} onChange={(e) => setNewAgentWebhook(e.target.value)} placeholder="https://your-agent-service.com/webhook" style={{ width: '100%' }} />
              <div className="muted" style={{ fontSize: '12px', marginTop: '4px' }}>当有新任务分配时，系统会向此 URL 发送通知</div>
            </div>
          </div>
        </Modal>
      ) : null}

      {showApiKey ? (
        <Modal title="API Key 已生成" onClose={() => setShowApiKey(null)} actions={<button onClick={() => setShowApiKey(null)}>关闭</button>}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <div className="muted" style={{ fontSize: '13px' }}>请妥善保存此 API Key，它只会显示一次：</div>
            <div style={{ padding: '12px', background: '#f5f5f5', borderRadius: '8px', fontFamily: 'monospace', fontSize: '13px', wordBreak: 'break-all' }}>{showApiKey}</div>
            <div className="muted" style={{ fontSize: '12px' }}>
              使用示例：<br />
              <code>curl -H "Authorization: Bearer {'{showApiKey}'}" \<br />&nbsp;&nbsp;{apiBase}/agent/me</code>
            </div>
          </div>
        </Modal>
      ) : null}

      {selectedAgent ? (
        <Modal title={`Agent: ${selectedAgent.name}`} onClose={() => setSelectedAgent(null)} actions={<button onClick={() => setSelectedAgent(null)}>关闭</button>}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <div>
              <label style={{ display: 'block', marginBottom: '8px', fontSize: '14px', fontWeight: 500 }}>描述</label>
              <div className="muted">{selectedAgent.description || '无描述'}</div>
            </div>
            <div>
              <label style={{ display: 'block', marginBottom: '8px', fontSize: '14px', fontWeight: 500 }}>能力</label>
              <div>{(selectedAgent.capabilities || []).join(', ') || '无'}</div>
            </div>
            <div>
              <label style={{ display: 'block', marginBottom: '8px', fontSize: '14px', fontWeight: 500 }}>Webhook 配置</label>
              <input
                defaultValue={selectedAgent.config?.webhook?.url || ''}
                placeholder="https://your-agent-service.com/webhook"
                style={{ width: '100%' }}
                onBlur={(e) => {
                  if (e.target.value !== (selectedAgent.config?.webhook?.url || '')) {
                    updateAgentWebhook(selectedAgent.id, e.target.value).catch(() => {});
                  }
                }}
              />
              <div className="muted" style={{ fontSize: '12px', marginTop: '4px' }}>修改后点击其他地方自动保存</div>
            </div>
            <div>
              <label style={{ display: 'block', marginBottom: '8px', fontSize: '14px', fontWeight: 500 }}>通信方式</label>
              <div style={{ display: 'flex', gap: '8px' }}>
                {selectedAgent.config?.webhook?.url ? <span style={{ color: '#27ae60' }}>✓ Webhook 推送</span> : <span style={{ color: '#f39c12' }}>⚠ 轮询模式 (Agent 主动拉取)</span>}
              </div>
            </div>
          </div>
        </Modal>
      ) : null}
    </div>
  );
}
