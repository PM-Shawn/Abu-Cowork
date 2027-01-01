import { z } from 'zod';
import { ack, empty, id, mutation, timestamp } from './common.ts';

/** A to-do a cloud task proposes: it waits on the server until a computer has it in its inbox. */
const todoProposal = z.strictObject({
  id, conversationId: id, title: z.string().min(1), summary: z.string().min(1), createdAt: timestamp,
});

export const todoMethods = {
  // The proposals for the inbox of the calling computer, oldest first.
  'todos.pull': { params: empty, result: z.strictObject({ items: z.array(todoProposal) }) },
  // The computer has saved these, so the server lets them go.
  'todos.ack': { params: mutation({ ids: z.array(id).min(1).max(1_000) }), result: ack },
};

export const todoEvents = {
  'todos.changed': z.strictObject({}),
};

export type TodoProposal = z.output<typeof todoProposal>;
