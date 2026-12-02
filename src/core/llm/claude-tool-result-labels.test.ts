import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Message, ToolResultContent } from '../../types';
import { toolResultToString } from '../tools/toolResultToString';

vi.mock('./tauriFetch', () => ({ getTauriFetch: vi.fn().mockResolvedValue(globalThis.fetch) }));

const mockCreate = vi.fn();
vi.mock('@anthropic-ai/sdk', () => {
  class MockAPIError extends Error {}
  return {
    default: class MockAnthropic {
      static APIError = MockAPIError;
      messages = { create: mockCreate };
    },
    APIError: MockAPIError,
  };
});

import { ClaudeAdapter } from './claude';
import { imageLabelBlock } from './toolResultImageCaptions';

const png = { type: 'base64' as const, media_type: 'image/png', data: 'iVBORw0KGgo=' };

type Block = { type: string; text?: string; content?: Block[] };

/** The content of the tool_result block the Claude route sends for one stored tool call. */
async function toolResultSent(resultContent: ToolResultContent[]): Promise<Block[]> {
  mockCreate.mockResolvedValue({ async *[Symbol.asyncIterator]() { yield { type: 'message_stop' }; } });
  const messages: Message[] = [
    { id: 'u1', role: 'user', content: 'look', timestamp: 1 },
    {
      id: 'a1', role: 'assistant', content: '', timestamp: 2,
      // The stored text of a result is what the tool registry keeps: its text blocks joined.
      toolCalls: [{ id: 'tc1', name: 'read_file', input: { path: '/d/a.pdf' }, result: toolResultToString(resultContent), resultContent }],
    } as Message,
  ];
  await new ClaudeAdapter().chat(messages, { apiKey: 'k', model: 'claude-sonnet-4-6', maxTokens: 100 }, () => {});
  const sent = (mockCreate.mock.calls[0][0] as { messages: Array<{ role: string; content: Block[] | string }> }).messages;
  const results = sent.flatMap((message) => (Array.isArray(message.content) ? message.content : [])).filter((block) => block.type === 'tool_result');
  expect(results).toHaveLength(1);
  return results[0].content ?? [];
}

// toolResultImageCaptions.ts describes this shape; this test holds the description to the code.
describe('ClaudeAdapter: what a tool result with labeled images is sent as', () => {
  beforeEach(() => mockCreate.mockReset());

  it('sends one text holding the manifest and every label in order, then the images in the same order', async () => {
    const content = await toolResultSent([
      { type: 'text', text: 'manifest' },
      imageLabelBlock('Page 3 of a.pdf, whole page'), { type: 'image', source: png },
      imageLabelBlock('Page 4 of a.pdf, whole page'), { type: 'image', source: { ...png, data: 'iVBORw0KGgoAAAAN' } },
    ]);
    expect(content.map((block) => block.type)).toEqual(['text', 'image', 'image']);
    expect(content[0].text).toBe('manifest\n[Page 3 of a.pdf, whole page]\n[Page 4 of a.pdf, whole page]');
    expect(content.slice(1)).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgoAAAAN' } },
    ]);
  });

  it('names the label of a picture it leaves out, so the labels that remain match the pictures that remain', async () => {
    // A PNG header that says 9000×9000 px: over the 8000 px a side this route takes.
    const header = new Uint8Array(33);
    header.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
    new DataView(header.buffer).setUint32(16, 9000);
    new DataView(header.buffer).setUint32(20, 9000);
    const large = { ...png, data: btoa(String.fromCharCode(...header)) };
    const content = await toolResultSent([
      { type: 'text', text: 'manifest' },
      imageLabelBlock('Page 3 of a.pdf, whole page'), { type: 'image', source: large },
      imageLabelBlock('Page 4 of a.pdf, whole page'), { type: 'image', source: png },
    ]);
    expect(content.map((block) => block.type)).toEqual(['text', 'image']);
    expect(content[1]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.data } });
    const [labels, note] = (content[0].text ?? '').split('\n\n');
    expect(labels).toBe('manifest\n[Page 3 of a.pdf, whole page]\n[Page 4 of a.pdf, whole page]');
    expect(note).toMatch(/^\[A picture of 9000×9000 px was left out of this request: .*\] \[This is the picture labeled "Page 3 of a\.pdf, whole page"\.\]$/);
  });
});
