/**
 * Example Webhook Server for TaskOS Agent
 *
 * This server receives webhook notifications from TaskOS when tasks are assigned
 * to your AI agent. It demonstrates how to:
 * 1. Verify webhook signatures
 * 2. Parse incoming task assignments
 * 3. Process tasks with your AI
 * 4. Update task status via API
 */

const http = require('http');
const crypto = require('crypto');
const url = require('url');

// Configuration
const PORT = process.env.PORT || 3000;
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || ''; // Set this if you configured webhook secret
const TASKOS_API_KEY = process.env.TASKOS_AGENT_API_KEY;
const TASKOS_API_URL = process.env.TASKOS_API_URL || 'http://localhost:8787';

// Simple task queue for processing
const taskQueue = [];

/**
 * Verify webhook signature
 */
function verifySignature(body, signature) {
  if (!WEBHOOK_SECRET) return true; // Skip verification if no secret set

  const expected = crypto
    .createHmac('sha256', WEBHOOK_SECRET)
    .update(body)
    .digest('hex');

  return signature === `sha256=${expected}`;
}

/**
 * Call TaskOS API
 */
async function taskosApi(path, options = {}) {
  const response = await fetch(`${TASKOS_API_URL}${path}`, {
    ...options,
    headers: {
      'Authorization': `Bearer ${TASKOS_API_KEY}`,
      'Content-Type': 'application/json',
      ...options.headers
    }
  });

  if (!response.ok) {
    throw new Error(`API error: ${response.status}`);
  }

  return response.json();
}

/**
 * Process a task with your AI
 */
async function processTask(task) {
  console.log(`[Processor] Processing task: ${task.title}`);

  // TODO: Implement your AI logic here
  // Example:
  // 1. Analyze task description
  // 2. Generate content
  // 3. Perform calculations
  // 4. Call external APIs

  // Simulate processing time
  await new Promise(r => setTimeout(r, 2000));

  // Example: Update task with AI results
  await taskosApi(`/agent/tasks/${task.id}/update`, {
    method: 'POST',
    body: JSON.stringify({
      notes: 'Task processed by AI',
      state: 'completed'
    })
  });

  // Complete the task
  await taskosApi('/changesets:propose', {
    method: 'POST',
    body: JSON.stringify({
      idempotency_key: `agent_${Date.now()}`,
      operations: [{
        type: 'task.update',
        taskId: task.id,
        patch: {
          status: 'done',
          description: task.description + '\n\n[AI Processed]'
        }
      }]
    })
  });

  console.log(`[Processor] Task completed: ${task.id}`);
}

/**
 * Process task queue
 */
async function processQueue() {
  while (taskQueue.length > 0) {
    const assignment = taskQueue.shift();
    try {
      await processTask(assignment.task);
    } catch (err) {
      console.error('[Processor] Error:', err);
    }
  }
}

// Start queue processor
setInterval(processQueue, 5000);

// Create HTTP server
const server = http.createServer(async (req, res) => {
  const parsedUrl = url.parse(req.url, true);

  // Health check endpoint
  if (parsedUrl.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', queueSize: taskQueue.length }));
    return;
  }

  // Main webhook endpoint
  if (parsedUrl.pathname === '/webhook' && req.method === 'POST') {
    let body = '';

    req.on('data', chunk => {
      body += chunk.toString();
    });

    req.on('end', async () => {
      try {
        // Verify signature
        const signature = req.headers['x-webhook-signature'];
        if (!verifySignature(body, signature)) {
          console.error('[Webhook] Invalid signature');
          res.writeHead(401);
          res.end('Unauthorized');
          return;
        }

        const event = req.headers['x-webhook-event'];
        const data = JSON.parse(body);

        console.log(`[Webhook] Received ${event}:`, JSON.stringify(data, null, 2));

        // Handle different event types
        switch (event) {
          case 'task.assigned':
            console.log(`[Webhook] New task assigned: ${data.task.title}`);

            // Accept the task
            await taskosApi(`/agent/tasks/${data.taskId}/accept`, {
              method: 'POST'
            });

            // Add to processing queue
            taskQueue.push(data);
            console.log(`[Webhook] Task added to queue, position: ${taskQueue.length}`);
            break;

          case 'task.updated':
            console.log(`[Webhook] Task updated: ${data.taskId}`);
            // Handle updates (e.g., human added feedback)
            break;

          case 'agent.ping':
            console.log('[Webhook] Ping received');
            break;

          default:
            console.log(`[Webhook] Unknown event: ${event}`);
        }

        res.writeHead(200);
        res.end('OK');
      } catch (err) {
        console.error('[Webhook] Error:', err);
        res.writeHead(500);
        res.end('Internal Server Error');
      }
    });

    return;
  }

  // 404 for other paths
  res.writeHead(404);
  res.end('Not Found');
});

server.listen(PORT, () => {
  console.log(`
╔══════════════════════════════════════════════════════════╗
║          TaskOS Agent Webhook Server                     ║
╠══════════════════════════════════════════════════════════╣
║  Port:        ${PORT}                                      ║
║  Webhook URL: http://localhost:${PORT}/webhook              ║
║  Health:      http://localhost:${PORT}/health               ║
╠══════════════════════════════════════════════════════════╣
║  Environment:                                            ║
║    - TASKOS_AGENT_API_KEY: ${TASKOS_API_KEY ? '✓ Set' : '✗ Not set'}                    ║
║    - TASKOS_API_URL:      ${TASKOS_API_URL}            ║
║    - WEBHOOK_SECRET:      ${WEBHOOK_SECRET ? '✓ Set' : '✗ Not set (unsecured)'}    ║
╚══════════════════════════════════════════════════════════╝
  `);
});

// Graceful shutdown
process.on('SIGINT', () => {
  console.log('\n[Server] Shutting down...');
  server.close(() => {
    process.exit(0);
  });
});
