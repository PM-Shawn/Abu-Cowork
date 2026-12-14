import type { RuntimeBrowserDialogInfo, RuntimeBrowserDialogReceipt, RuntimeBrowserOperationContext,
  RuntimeBrowserOperationState, RuntimeBrowserOperationTarget } from '@/core/browser/runtimeBrowserOperation';
import { RuntimeCapabilityFailure } from '@/core/tools/runtimeCapabilityFailure';
import type { BatchResult } from '../../../../abu-browser-bridge/src/types';

type Waiting = Extract<RuntimeBrowserOperationState, { state: 'waiting' }>;
type Reason = Extract<RuntimeBrowserOperationState, { state: 'terminal' }>['reason'];

export interface BrowserOperationMetadata {
  browserOperation?: RuntimeBrowserOperationState;
  browserDialog?: RuntimeBrowserDialogReceipt;
  browserOutcome?: { success: boolean; actions: { action: string; success: boolean; error?: string }[] };
}

/** The bridge marks the interrupted dispatch as failed even when the page asked for sign-in after it ran. */
export function batchHandoffResult(batch: BatchResult, message: string, stepCompleted: boolean) {
  const { failedStep, completedSteps, remainingSteps, ...report } = batch;
  if (!failedStep) throw new RuntimeCapabilityFailure('Browser batch handoff has no interrupted step');
  const { index, action, durationMs } = failedStep;
  return {
    ...report, stopped: 'handoff', message,
    completedSteps: stepCompleted ? [...completedSteps, { index, action, durationMs, ok: true }] : completedSteps,
    remainingSteps: stepCompleted ? remainingSteps : remainingSteps + 1,
  };
}

/** One admitted dispatch publishes ordered intermediate and terminal facts. */
export function createNodeBrowserOperation(options: {
  identity: RuntimeBrowserOperationContext;
  toolName: string;
  reportMetadata(metadata: BrowserOperationMetadata): void | Promise<void>;
}) {
  let sequence = 0;
  let terminal = false;
  let target: RuntimeBrowserOperationTarget | undefined;
  let reason: Reason;
  const dialogs = new Set<string>();
  const actions: NonNullable<BrowserOperationMetadata['browserOutcome']>['actions'] = [];
  const deliveryFailures: unknown[] = [];
  let delivery: Promise<void> = Promise.resolve();
  function publish(metadata: BrowserOperationMetadata): Promise<void> {
    const original = delivery.then(() => options.reportMetadata(metadata), () => options.reportMetadata(metadata));
    delivery = original;
    void original.then(() => {}, error => { deliveryFailures.push(error); });
    return original;
  }
  let arrive!: (state: Waiting) => void;
  const waiting = new Promise<Waiting>(resolve => { arrive = resolve; });
  function next() {
    if (terminal || !Number.isSafeInteger(++sequence)) throw new RuntimeCapabilityFailure('Browser operation already ended');
    return { actionId: options.identity.actionId, environmentId: options.identity.environmentId,
      toolName: options.toolName, sequence };
  }
  function captureReceipt(receipt: RuntimeBrowserDialogReceipt): RuntimeBrowserDialogReceipt {
    if (receipt.environmentId !== options.identity.environmentId) throw new RuntimeCapabilityFailure('Dialog belongs to another environment');
    return Object.freeze({ actionId: receipt.actionId, environmentId: receipt.environmentId, dialogId: receipt.dialogId,
      sourceOrigin: receipt.sourceOrigin, target: captureTarget(receipt.target) });
  }
  function captureTarget(value: RuntimeBrowserOperationTarget): RuntimeBrowserOperationTarget {
    return Object.freeze({ tabId: value.tabId, frameId: value.frameId, nativeFrameId: value.nativeFrameId, loaderId: value.loaderId });
  }
  return Object.freeze({ waiting, identity: options.identity,
    get terminal() { return terminal; },
    get hasTarget() { return target !== undefined; },
    setTarget(value: RuntimeBrowserOperationTarget) { target = captureTarget(value); },
    markUnknown(value: NonNullable<Reason>) { reason ??= value; },
    recordAction(action: string, success: boolean, error?: string) {
      actions.push({ action, success, ...(error !== undefined ? { error } : {}) });
    },
    observeDialog(receipt: RuntimeBrowserDialogReceipt) {
      return publish({ browserDialog: captureReceipt(receipt) });
    },
    async waitForDialog(receipt: RuntimeBrowserDialogReceipt, dialog: RuntimeBrowserDialogInfo): Promise<void> {
      if (receipt.actionId !== options.identity.actionId || dialogs.has(receipt.dialogId)) {
        throw new RuntimeCapabilityFailure('Dialog is not a new event for the original action');
      }
      const captured = captureReceipt(receipt);
      dialogs.add(captured.dialogId);
      const state: Waiting = Object.freeze({ ...next(), state: 'waiting', receipt: captured, dialog: Object.freeze({
        type: dialog.type, message: dialog.message, defaultPrompt: dialog.defaultPrompt, openedAt: dialog.openedAt }) });
      await publish({ browserOperation: state });
      arrive(state);
    },
    async finish(result: unknown, success: boolean): Promise<RuntimeBrowserOperationState> {
      const base = next();
      terminal = true;
      await Promise.allSettled([delivery]);
      success = success && !reason && !deliveryFailures.length && actions.every(action => action.success);
      const state: RuntimeBrowserOperationState = Object.freeze({ ...base, state: 'terminal', success,
        execution: success ? 'completed' : 'unknown', ...(result !== undefined ? { result: structuredClone(result) } : {}),
        ...(target ? { target } : {}), ...(reason ? { reason } : {}) });
      await Promise.allSettled([publish({ browserOperation: state,
        browserOutcome: { success, actions: actions.map(action => ({ ...action })) } })]);
      if (deliveryFailures.length === 1) throw deliveryFailures[0];
      if (deliveryFailures.length > 1) throw new AggregateError([...deliveryFailures], 'Browser state delivery failed', { cause: deliveryFailures[0] });
      return state;
    },
  });
}

export type NodeBrowserOperation = ReturnType<typeof createNodeBrowserOperation>;
