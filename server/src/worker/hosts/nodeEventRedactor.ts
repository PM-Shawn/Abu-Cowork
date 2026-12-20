import type { Conversation, Message } from '@/types';
import type { PortFrame } from '../../../../sidecar/src/portFrameCoalescer';
import type { createNodeSecretRedactor } from './nodeSecretRedactor';

/** Hold possible credential prefixes until the same message supplies more text. */
export function createNodeEventRedactor(redactor: ReturnType<typeof createNodeSecretRedactor>, seed: Conversation) {
  const messageOrder = new Map([[seed.id, seed.messages.map(message => message.id)]]);
  const pending = new Map<string, { conversationId: string; messageId: string; text: string }>();
  const thoughts = new Map<string, { conversationId: string; messageId: string; text: string }>();
  const key = (conversationId: string, messageId: string) => JSON.stringify([conversationId, messageId]);

  function target(conversationId: string, messageId?: string): string {
    const id = messageId ?? messageOrder.get(conversationId)?.at(-1);
    if (!id) throw new Error('Text event refers to an unknown message');
    return id;
  }

  function filter(conversationId: string, messageId: string, text: string, append = false): string {
    const id = key(conversationId, messageId);
    const result = redactor.split((append ? pending.get(id)?.text ?? '' : '') + text);
    if (result.pending) pending.set(id, { conversationId, messageId, text: result.pending });
    else pending.delete(id);
    return result.visible;
  }

  function thinking(conversationId: string, messageId: string, text: string) {
    const result = redactor.split(text);
    const id = key(conversationId, messageId);
    if (result.pending) thoughts.set(id, { conversationId, messageId, text });
    else thoughts.delete(id);
    return result.visible;
  }

  function message(conversationId: string, raw: Message): Message {
    const result = redactor.value(raw);
    pending.delete(key(conversationId, raw.id));
    if (raw.role !== 'assistant' || raw.streamEnded) return result;
    if (raw.thinking) result.thinking = thinking(conversationId, raw.id, raw.thinking);
    if (typeof raw.content === 'string') result.content = filter(conversationId, raw.id, raw.content);
    else if (Array.isArray(raw.content) && Array.isArray(result.content)) {
      const original = raw.content.at(-1);
      const sanitized = result.content.at(-1);
      if (original?.type === 'text' && sanitized?.type === 'text') sanitized.text = filter(conversationId, raw.id, original.text);
    }
    return result;
  }

  function finish(conversationId?: string, messageId?: string): PortFrame[] {
    const frames: PortFrame[] = [];
    for (const [id, item] of thoughts) {
      if (conversationId !== undefined && item.conversationId !== conversationId) continue;
      if (messageId !== undefined && item.messageId !== messageId) continue;
      frames.push(redactor.value({ p: 'chat', m: 'appendThinking', a: [item.conversationId, item.text, item.messageId] }));
      thoughts.delete(id);
    }
    for (const [id, item] of pending) {
      if (conversationId !== undefined && item.conversationId !== conversationId) continue;
      if (messageId !== undefined && item.messageId !== messageId) continue;
      frames.push(redactor.value({ p: 'chat', m: 'appendText', a: [item.conversationId, item.text, item.messageId] }));
      pending.delete(id);
    }
    return frames;
  }

  return {
    finish,
    frames(input: readonly PortFrame[]): PortFrame[] {
      const output: PortFrame[] = [];
      for (const raw of input) {
        const frame = redactor.value(raw);
        const conversationId = raw.a[0] as string;
        if (raw.p === 'chat') {
          if (raw.m === 'addMessage') {
            const original = raw.a[1] as Message;
            const ids = messageOrder.get(conversationId) ?? [];
            ids.push(original.id);
            messageOrder.set(conversationId, ids);
            frame.a[1] = message(conversationId, original);
          } else if (raw.m === 'appendText' || raw.m === 'setLastMessageContent') {
            const messageId = target(conversationId, raw.a[2] as string | undefined);
            frame.a[1] = filter(conversationId, messageId, raw.a[1] as string, raw.m === 'appendText');
          } else if (raw.m === 'appendThinking') {
            frame.a[1] = thinking(conversationId, target(conversationId, raw.a[2] as string | undefined), raw.a[1] as string);
          } else if (raw.m === 'finishStreaming') {
            output.push(...finish(conversationId, target(conversationId, raw.a[1] as string | undefined)));
          } else if (raw.m === 'cancelStreaming') {
            output.push(...finish(conversationId));
          } else if (raw.m === 'deleteMessagesFrom') {
            const ids = messageOrder.get(conversationId) ?? [];
            const index = ids.indexOf(raw.a[1] as string);
            if (index >= 0) for (const id of ids.splice(index)) {
              pending.delete(key(conversationId, id));
              thoughts.delete(key(conversationId, id));
            }
          }
        } else if (raw.p === 'session') {
          frame.a[1] = message(conversationId, raw.a[1] as Message);
        }
        output.push(frame);
      }
      return output;
    },
  };
}
