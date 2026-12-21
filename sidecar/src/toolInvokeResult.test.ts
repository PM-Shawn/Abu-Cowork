import { describe, expect, it, vi } from 'vitest';
import { readFileThroughTool } from '@/core/context/compaction';
import { unwrapToolInvokeResult } from './toolInvokeResult';

describe('tool invocation result metadata', () => {
  it('returns the source of a conversation read to the calling loop', () => {
    const reportMetadata = vi.fn();
    const wire = JSON.parse(JSON.stringify({ result: 'conversation', metadata: { readConversationText: true } }));
    expect(unwrapToolInvokeResult(wire, { reportMetadata })).toBe('conversation');
    expect(reportMetadata).toHaveBeenCalledWith({ readConversationText: true });
  });

  it('rejects a malformed conversation read marker', () => {
    const reportMetadata = vi.fn();
    expect(() => unwrapToolInvokeResult({ result: 'body', metadata: { readConversationText: 'true' } }, { reportMetadata }))
      .toThrow('Invalid tool.invoke conversation read');
    expect(reportMetadata).not.toHaveBeenCalled();
  });

  it('restores text after the shell result crosses the JSON boundary', async () => {
    const read = readFileThroughTool(async (_input, context) => {
      const wire = JSON.parse(JSON.stringify({
        result: 'current file contents',
        metadata: { fileReadOutcome: { kind: 'text', startLine: 1, lineCount: 1, totalLines: 1, bodyStart: 0 } },
      }));
      const result = unwrapToolInvokeResult(wire, context);
      expect(context.allowPermissionPrompts).toBe(false);
      return result as string;
    }, { conversationId: 'conversation' });
    expect(await read('/workspace/file.txt')).toBe('current file contents');
  });

  it('rejects invalid read metadata before reporting a successful read', () => {
    const reportMetadata = vi.fn();
    expect(() => unwrapToolInvokeResult({ result: 'body', metadata: { fileReadOutcome: { kind: 'text' } } }, { reportMetadata }))
      .toThrow('Invalid tool.invoke file read outcome envelope');
    expect(reportMetadata).not.toHaveBeenCalled();
  });

  it.each([true, false])('hands the run the result status %s a browser tool reported in the shell', (resultIsError) => {
    const reportMetadata = vi.fn();
    const wire = JSON.parse(JSON.stringify({ result: 'Error: invalid field', metadata: { resultIsError } }));
    expect(unwrapToolInvokeResult(wire, { reportMetadata })).toBe('Error: invalid field');
    expect(reportMetadata).toHaveBeenCalledWith({ resultIsError });
  });

  it('rejects a result status that is not a boolean', () => {
    const reportMetadata = vi.fn();
    expect(() => unwrapToolInvokeResult({ result: 'body', metadata: { resultIsError: 'no' } }, { reportMetadata }))
      .toThrow('Invalid tool.invoke result status envelope');
    expect(reportMetadata).not.toHaveBeenCalled();
  });
});
