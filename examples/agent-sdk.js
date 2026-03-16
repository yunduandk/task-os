/**
 * TaskOS Agent SDK
 * Example implementation for external AI agents to interact with TaskOS
 *
 * Usage:
 *   const agent = new TaskOSAgent({
 *     apiKey: 'your-agent-api-key',
 *     baseUrl: 'http://localhost:8787'
 *   });
 *   await agent.connect();
 *   const tasks = await agent.getTasks();
 */

class TaskOSAgent {
  constructor(config) {
    this.apiKey = config.apiKey;
    this.baseUrl = config.baseUrl || 'http://localhost:8787';
    this.eventSource = null;
    this.onTaskAssigned = config.onTaskAssigned || (() => {});
    this.onTaskUpdated = config.onTaskUpdated || (() => {});
    this.pollingInterval = config.pollingInterval || 30000; // 30s default
    this.pollingTimer = null;
    this.agent = null;
  }

  // Helper: Make authenticated API call
  async api(path, options = {}) {
    const url = `${this.baseUrl}${path}`;
    const headers = {
      'Authorization': `Bearer ${this.apiKey}`,
      'Content-Type': 'application/json',
      ...options.headers
    };

    const response = await fetch(url, {
      ...options,
      headers
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.message || `HTTP ${response.status}`);
    }

    return response.json();
  }

  // Connect and get agent identity
  async connect() {
    const { agent } = await this.api('/agent/me');
    this.agent = agent;
    console.log(`[Agent] Connected as ${agent.name} (${agent.id})`);
    return agent;
  }

  // Get tasks assigned to this agent
  async getTasks(filters = {}) {
    const params = new URLSearchParams();
    if (filters.state) params.set('state', filters.state);
    if (filters.assignmentType) params.set('assignment_type', filters.assignmentType);

    const { tasks } = await this.api(`/agent/tasks?${params}`);
    return tasks;
  }

  // Accept a pending task
  async acceptTask(taskId) {
    const result = await this.api(`/agent/tasks/${taskId}/accept`, {
      method: 'POST'
    });
    console.log(`[Agent] Accepted task ${taskId}`);
    return result;
  }

  // Update task progress
  async updateTask(taskId, { notes, state }) {
    const result = await this.api(`/agent/tasks/${taskId}/update`, {
      method: 'POST',
      body: JSON.stringify({ notes, state })
    });
    console.log(`[Agent] Updated task ${taskId}: ${state || 'notes'}`);
    return result;
  }

  // Submit feedback for human review
  async submitFeedback(taskId, message, requestChanges = false) {
    const result = await this.api(`/agent/tasks/${taskId}/feedback`, {
      method: 'POST',
      body: JSON.stringify({ message, requestChanges })
    });
    console.log(`[Agent] Submitted feedback for task ${taskId}`);
    return result;
  }

  // Mark task as completed
  async completeTask(taskId, notes = '') {
    // First update via agent API
    await this.updateTask(taskId, { state: 'completed', notes });

    // Then propose changeset to update task status (requires write scope)
    const result = await this.api('/changesets:propose', {
      method: 'POST',
      body: JSON.stringify({
        idempotency_key: `agent_complete_${Date.now()}`,
        operations: [{
          type: 'task.update',
          taskId: taskId,
          patch: { status: 'done' }
        }]
      })
    });

    // Auto-apply if allowed
    if (result.changeset?.policyDecision === 'ALLOW') {
      await this.api(`/changesets/${result.changeset.id}/apply`, {
        method: 'POST',
        body: JSON.stringify({})
      });
    }

    return result;
  }

  // Start real-time SSE stream
  startRealtimeStream() {
    if (this.eventSource) {
      console.log('[Agent] Stream already active');
      return;
    }

    const url = `${this.baseUrl}/events?token=${encodeURIComponent(this.apiKey)}&types=task.created,task.updated,task.deleted,agent_run.started`;
    this.eventSource = new EventSource(url);

    this.eventSource.onopen = () => {
      console.log('[Agent] Real-time stream connected');
    };

    this.eventSource.onmessage = (event) => {
      console.log('[Agent] Keepalive:', event.data);
    };

    this.eventSource.addEventListener('task.created', (e) => {
      const data = JSON.parse(e.data);
      console.log('[Agent] Task created:', data);
    });

    this.eventSource.addEventListener('task.updated', (e) => {
      const data = JSON.parse(e.data);
      console.log('[Agent] Task updated:', data);
      this.onTaskUpdated(data);
    });

    this.eventSource.onerror = (err) => {
      console.error('[Agent] Stream error:', err);
      // Auto-reconnect
      setTimeout(() => this.startRealtimeStream(), 5000);
    };
  }

  // Stop SSE stream
  stopRealtimeStream() {
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
      console.log('[Agent] Stream stopped');
    }
  }

  // Start polling mode (fallback for environments without SSE)
  startPolling() {
    if (this.pollingTimer) return;

    console.log(`[Agent] Starting polling (every ${this.pollingInterval}ms)`);

    const poll = async () => {
      try {
        const tasks = await this.getTasks({ state: 'pending' });
        if (tasks.length > 0) {
          console.log(`[Agent] Found ${tasks.length} pending tasks`);
          for (const task of tasks) {
            this.onTaskAssigned(task);
          }
        }
      } catch (err) {
        console.error('[Agent] Polling error:', err);
      }
    };

    poll(); // Initial poll
    this.pollingTimer = setInterval(poll, this.pollingInterval);
  }

  // Stop polling
  stopPolling() {
    if (this.pollingTimer) {
      clearInterval(this.pollingTimer);
      this.pollingTimer = null;
      console.log('[Agent] Polling stopped');
    }
  }

  // Disconnect
  disconnect() {
    this.stopRealtimeStream();
    this.stopPolling();
    console.log('[Agent] Disconnected');
  }
}

// Example: Simple AI Agent that accepts and processes tasks
async function runExample() {
  const agent = new TaskOSAgent({
    apiKey: process.env.TASKOS_AGENT_API_KEY,
    baseUrl: process.env.TASKOS_API_URL || 'http://localhost:8787',
    pollingInterval: 30000,

    onTaskAssigned: async (assignment) => {
      console.log('New task assigned:', assignment.task.title);

      // Accept the task
      await agent.acceptTask(assignment.task.id);

      // Process the task (your AI logic here)
      console.log('Processing task...');
      await new Promise(r => setTimeout(r, 2000)); // Simulate work

      // Complete the task
      await agent.completeTask(
        assignment.task.id,
        'Task processed by AI agent'
      );

      console.log('Task completed!');
    },

    onTaskUpdated: (data) => {
      console.log('Task updated:', data);
    }
  });

  // Connect
  await agent.connect();

  // Option 1: Use SSE for real-time updates
  agent.startRealtimeStream();

  // Option 2: Use polling (fallback)
  // agent.startPolling();

  // Get initial pending tasks
  const pendingTasks = await agent.getTasks({ state: 'pending' });
  console.log(`Found ${pendingTasks.length} pending tasks`);

  // Keep running
  process.on('SIGINT', () => {
    console.log('\nShutting down...');
    agent.disconnect();
    process.exit(0);
  });
}

// Run if called directly
if (require.main === module) {
  runExample().catch(console.error);
}

module.exports = { TaskOSAgent };
