import { invoke } from '@tauri-apps/api/core';

/** Wait for the shell to accept extraction before the run closes its RPC channel. */
export function scheduleMemoryExtraction(_conversationId: string, _workspacePath?: string | null): Promise<void> {
  return invoke('memory_extract');
}
