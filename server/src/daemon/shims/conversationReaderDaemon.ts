import type { ConversationReader } from '@/core/agent/ports/conversationReader';

// The daemon's replacement for `src/core/agent/ports/conversationReader.ts` in the
// server bundle: the real default reads the renderer's chat store. The daemon installs
// a reader over its own records (`ServerGoals.install`) before the goal driver runs.

let reader: ConversationReader | undefined;

export function getConversationReader(): ConversationReader {
  if (!reader) throw new Error('The server conversation reader is not installed');
  return reader;
}

export function setConversationReader(next: ConversationReader): void {
  reader = next;
}
