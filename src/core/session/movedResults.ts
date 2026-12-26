/**
 * The results saved as files (`results/<name>.txt`) of a conversation that moves between this
 * computer and the cloud. The files travel beside the conversation, and its records name them by
 * their path, so the side that takes the conversation writes its own paths into them.
 */
import type { Message, ToolResultFileRef } from '@/types';
import type { ExecutionStepSnapshot } from '@/types/execution';
import type { StreamSnapshotEntry } from './ledgerReader';
import { readToolResultFileReference, rewriteToolResultFileNote } from './toolResultFileReference';

/** The records of a conversation that can name a saved result. */
interface ConversationRecords {
  'messages.jsonl': string;
  'stream-snapshot.json': Record<string, unknown> | null;
}

interface ResultHolder {
  text: string | undefined;
  ref: ToolResultFileRef;
  write(text: string | undefined, ref: ToolResultFileRef): void;
}

const RESULT_PATH = /^results\/([A-Za-z0-9_-]+\.txt)$/;
/** What every line with a saved result holds; the other lines are left as they are. */
const MAY_NAME_RESULT = /results|session-memory/;

const nameOf = ({ relPath }: ToolResultFileRef): string | undefined => RESULT_PATH.exec(relPath)?.[1];

function holdersIn(message: Partial<Message>, conversationId: string): ResultHolder[] {
  const holders: ResultHolder[] = [];
  for (const call of [...message.toolCalls ?? [], ...message.toolCallsForContext ?? []]) {
    const ref = call.fullResultRef ?? (call.result === undefined ? undefined : readToolResultFileReference(call.result, conversationId));
    if (!ref || ref.missing) continue;
    holders.push({ text: call.result, ref, write(text, placed) {
      if (text !== undefined) call.result = text;
      call.fullResultRef = placed;
    } });
  }
  const addSteps = (steps: readonly ExecutionStepSnapshot[]): void => {
    for (const { detailBlocks, childSteps } of steps) {
      for (const block of detailBlocks ?? []) {
        const ref = block.content && readToolResultFileReference(block.content, conversationId);
        if (ref) holders.push({ text: block.content, ref, write(text) { block.content = text; } });
      }
      addSteps(childSteps ?? []);
    }
  };
  addSteps(message.executionSteps ?? []);
  return holders;
}

function snapshotMessages(snapshot: ConversationRecords['stream-snapshot.json']): Message[] {
  const { messages, entries } = (snapshot ?? {}) as { messages?: Message[]; entries?: StreamSnapshotEntry[] };
  return [...messages ?? [], ...(entries ?? []).map(({ message }) => message)];
}

/** The names of the saved results the records of `conversationId` refer to. */
export function savedResultNames(records: ConversationRecords, conversationId: string): string[] {
  const lines = records['messages.jsonl'].split('\n').filter(line => MAY_NAME_RESULT.test(line)).map(line => JSON.parse(line) as Partial<Message>);
  const names = [...lines, ...snapshotMessages(records['stream-snapshot.json'])]
    .flatMap(message => holdersIn(message, conversationId)).flatMap(({ ref }) => nameOf(ref) ?? []);
  return [...new Set(names)];
}

/**
 * The records with every saved result named by its place in `directory`. One that is not among
 * `held` has no file there, and the text says that it is unavailable.
 */
export function placeResults<Records extends ConversationRecords>(
  records: Records, { conversationId, directory, held }: { conversationId: string; directory: string; held: ReadonlySet<string> },
): Records {
  const root = directory.replace(/\\/g, '/').replace(/\/$/, '');
  const place = (message: Partial<Message>): boolean => {
    const holders = holdersIn(message, conversationId);
    for (const { text, ref, write } of holders) {
      const name = nameOf(ref);
      const missing = name === undefined || !held.has(name);
      write(text === undefined ? undefined : rewriteToolResultFileNote(text, `${root}/${name}`, missing),
        { relPath: ref.relPath, ...(missing && { missing }) });
    }
    return holders.length > 0;
  };

  // The marks of the snapshot are lengths of the ledger, which move with the lines before them.
  const moved: { end: number; by: number }[] = [];
  let end = 0;
  const lines = records['messages.jsonl'].split('\n').map((line) => {
    end += line.length + 1;
    if (!MAY_NAME_RESULT.test(line)) return line;
    const message = JSON.parse(line) as Partial<Message>;
    if (!place(message)) return line;
    const placed = JSON.stringify(message);
    moved.push({ end, by: placed.length - line.length });
    return placed;
  });
  const shifted = (mark: number): number => moved.reduce((sum, change) => (change.end <= mark ? sum + change.by : sum), mark);

  const snapshot = structuredClone(records['stream-snapshot.json']) as (Record<string, unknown> & { ledgerBytes?: number; entries?: StreamSnapshotEntry[] }) | null;
  if (snapshot) {
    snapshotMessages(snapshot).forEach(place);
    if (snapshot.ledgerBytes !== undefined) snapshot.ledgerBytes = shifted(snapshot.ledgerBytes);
    for (const entry of snapshot.entries ?? []) if (entry.stamp !== undefined) entry.stamp = shifted(entry.stamp);
  }
  return { ...records, 'messages.jsonl': lines.join('\n'), 'stream-snapshot.json': snapshot };
}
