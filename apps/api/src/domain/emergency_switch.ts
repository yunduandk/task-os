// Emergency switch for globally disabling agent writes
// Can be controlled via environment variable or API

let globalAgentWriteDisabled = false;

export function isAgentWriteDisabled(): boolean {
  // Check environment variable first (highest priority)
  if (process.env.TASK_OS_DISABLE_AGENT_WRITES === 'true') {
    return true;
  }

  // Check in-memory flag
  return globalAgentWriteDisabled;
}

export function setAgentWriteDisabled(disabled: boolean): void {
  globalAgentWriteDisabled = disabled;
}

export function getAgentWriteStatus(): { disabled: boolean; source: string } {
  if (process.env.TASK_OS_DISABLE_AGENT_WRITES === 'true') {
    return { disabled: true, source: 'environment' };
  }

  return {
    disabled: globalAgentWriteDisabled,
    source: globalAgentWriteDisabled ? 'api' : 'none'
  };
}

// Middleware-like function to check if agent writes are allowed
export function checkAgentWriteAllowed(actorType: string): void {
  if (isAgentWriteDisabled() && actorType === 'agent') {
    throw new Error('Agent writes are temporarily disabled by administrator');
  }
}
