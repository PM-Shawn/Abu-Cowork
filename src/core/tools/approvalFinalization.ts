import type { ToolApprovalDecision } from './registry';
import type { OperationAuthorizationDecision, ToolOperationAuthorization } from './operationAuthorization';
import type { ToolFileAccess } from '@/core/tools/fileOperation';

interface ApprovalOperation {
  authorization?: ToolOperationAuthorization;
  input: Readonly<Record<string, unknown>>;
  recordDenial: (decision: Exclude<OperationAuthorizationDecision, { decision: 'allow' }>) => void;
  reportConsent: () => void;
  checkPermissions?: () => ToolApprovalDecision | null | Promise<ToolApprovalDecision | null>;
  files?: ToolFileAccess;
  release?: () => void;
  getScopeId?: () => string | undefined;
}

const operations = new WeakMap<ToolApprovalDecision, ApprovalOperation>();

export function rememberToolApproval(decision: ToolApprovalDecision, operation: ApprovalOperation): void {
  operations.set(decision, operation);
}

export function filesForToolApproval(decision: ToolApprovalDecision): ToolFileAccess | undefined {
  return operations.get(decision)?.files;
}

export function scopeForToolApproval(decision: ToolApprovalDecision): string | undefined {
  return operations.get(decision)?.getScopeId?.();
}

export async function releaseToolApproval(decision: ToolApprovalDecision): Promise<void> {
  const operation = operations.get(decision);
  if (!operation) return;
  operations.delete(decision);
  try {
    await operation.files?.dispose();
  } finally {
    operation.release?.();
  }
}

/** The refusal of an operation authorization, keeping whether the person cancelled it. */
export function operationDenial(denied: Exclude<OperationAuthorizationDecision, { decision: 'allow' }>): ToolApprovalDecision {
  return { decision: 'deny', reason: denied.reason, ...(denied.denialKind === 'user-cancelled' ? { cancelledByUser: true as const } : {}) };
}

/** A synchronous allow has passed every check immediately before consumption. */
export function finalizeToolApproval(decision: ToolApprovalDecision): ToolApprovalDecision | Promise<ToolApprovalDecision> {
  const operation = operations.get(decision);
  if (!operation || decision.decision === 'deny') return decision;
  const checked = operation.authorization?.validate(operation.input) ?? { decision: 'allow' };
  if (checked.decision === 'reauthorize') {
    return operation.authorization!.authorize(operation.input).then(result => {
      if (result.decision === 'allow') return decision;
      operation.recordDenial(result);
      return operationDenial(result);
    });
  }
  if (checked.decision === 'deny') {
    operation.recordDenial(checked);
    return operationDenial(checked);
  }
  const permissions = operation.checkPermissions?.();
  if (permissions instanceof Promise) return permissions.then(result => result ?? decision);
  if (permissions) return permissions;
  operation.reportConsent();
  return decision;
}
