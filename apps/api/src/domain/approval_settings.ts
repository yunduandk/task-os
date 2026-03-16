export function defaultWorkspaceApprovalSettings(workspaceId: string) {
  return {
    workspaceId,
    approverRoles: ['manager', 'boss'] as Array<'boss' | 'manager' | 'employee'>,
    approverUserIds: [] as string[],
    allowSelfApprove: true, // MVP: Allow self-approval by default for single-user workspaces
    defaultTtlMinutes: null as number | null,
    defaultSlaMinutes: null as number | null,
    escalateAfterMinutes: null as number | null
  };
}
