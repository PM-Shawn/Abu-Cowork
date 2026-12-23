import type { SettingsReader } from './ports/settingsReaderTypes';
import type { ToolInvoker } from './ports/toolInvoker';
import type { ToolExecutionContext } from '@/types';
import type { ToolFileAccess } from '../tools/fileOperation';
import type { SupportedLocale } from '@/i18n/types';
import type { RuntimeLoopContinuation } from './runtimeContinuation';
import type { RuntimeDelegatePort } from './runtimeDelegation';
import type { RuntimeModelIdentity } from './runtimeModelIdentity';

export interface RuntimeDirectories {
  homeDir: string;
  appDataDir: string;
  resourceDir: string;
  memoryDir: string;
  tempDir: string;
  workspaceDir: string;
}

/** Host services used by the shared runner and its compatibility adapters. */
export interface RuntimeHostTransport {
  request(method: string, params: unknown): Promise<unknown>;
  notify(method: string, params: unknown): void;
  drain(): Promise<void>;
}

export function isCloudToolUseId(id: unknown): id is string {
  return typeof id === 'string' && /^abu_[a-f0-9]{36}$/.test(id);
}

/** One trusted execution scope, installed before input preparation begins. */
export interface RuntimeHost {
  readonly prepareDisplay?: <T>(value: T) => T;
  /** A null key means this task uses global memory only. */
  readonly memoryProjectKey?: string | null;
  readonly runId: string;
  readonly conversationId: string;
  readonly settingsReader: SettingsReader;
  readonly directories: Readonly<RuntimeDirectories>;
  readonly toolInvoker: ToolInvoker;
  readonly transport: RuntimeHostTransport;
  readonly signal: AbortSignal;
  readonly locale: SupportedLocale;
  readonly resourceFiles: Pick<ToolFileAccess, 'exists' | 'readTextFile' | 'readDir' | 'stat'>
    & { lstat?: ToolFileAccess['stat']; readFile?: ToolFileAccess['readFile'] };
  readonly continuation?: RuntimeLoopContinuation;
  readonly delegation?: RuntimeDelegatePort;
  readonly modelIdentity?: RuntimeModelIdentity;
  readonly toolUseId?: (assistantMessageId: string, index: number, providerId: string, agentRunId?: string) => string;
  readonly commandExecution?: { readonly commandIds: true };
  openFileOperation(toolName: string, input: Record<string, unknown>, context?: ToolExecutionContext): Promise<ToolFileAccess>;
}
