import { z } from 'zod';

const identifier = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const contextSchema = z.strictObject({
  actionId: identifier,
  environmentId: identifier,
  replyTo: z.strictObject({ actionId: identifier, dialogId: identifier }).optional(),
});

export type RuntimeBrowserOperationContext = Readonly<z.infer<typeof contextSchema>>;

export interface RuntimeBrowserOperationTarget {
  readonly tabId: number;
  readonly frameId: string;
  readonly nativeFrameId: string;
  readonly loaderId: string;
}

export interface RuntimeBrowserDialogReceipt {
  readonly actionId: string;
  readonly environmentId: string;
  readonly dialogId: string;
  readonly target: RuntimeBrowserOperationTarget;
  readonly sourceOrigin: string;
}

export interface RuntimeBrowserDialogInfo {
  readonly type: string;
  readonly message: string;
  readonly defaultPrompt: string;
  readonly openedAt: number;
}

interface RuntimeBrowserOperationStateBase {
  readonly actionId: string;
  readonly environmentId: string;
  readonly toolName: string;
  readonly sequence: number;
}

export type RuntimeBrowserOperationState =
  | (RuntimeBrowserOperationStateBase & {
    readonly state: 'waiting';
    readonly receipt: RuntimeBrowserDialogReceipt;
    readonly dialog: RuntimeBrowserDialogInfo;
    readonly success?: never;
  })
  | (RuntimeBrowserOperationStateBase & {
    readonly state: 'terminal';
    readonly success: boolean;
    readonly execution: 'completed' | 'unknown';
    readonly result?: unknown;
    readonly target?: RuntimeBrowserOperationTarget;
    readonly reason?: 'cancelled' | 'dialog_expired' | 'page_closed' | 'operation_failed';
  });

/** Capture the caller's dispatch identity independently of model arguments. */
export function captureRuntimeBrowserOperation(raw: unknown, environmentId: string): RuntimeBrowserOperationContext {
  const context = contextSchema.parse(raw);
  if (context.environmentId !== environmentId) throw new Error('Browser operation belongs to another environment');
  if (context.replyTo) Object.freeze(context.replyTo);
  return Object.freeze(context);
}
