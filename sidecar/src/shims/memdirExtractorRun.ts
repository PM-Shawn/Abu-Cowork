import { invoke } from '@tauri-apps/api/core';
import { currentRuntimeHost } from '../runtimeHostContext';
import type { ShimThrowKind } from './shimThrowKind';

export const SHIM_THROW_KIND: ShimThrowKind = 'wiring-guard';

/** Wait for the desktop to accept extraction before closing the RPC channel. */
export function scheduleMemoryExtraction(_conversationId: string, _workspacePath?: string | null): Promise<void> {
  if (currentRuntimeHost()) throw new Error('This runtime does not provide background memory extraction');
  return invoke('memory_extract');
}
