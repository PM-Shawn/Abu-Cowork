import { describe, expect, it } from 'vitest';
import { coerceNumericArgs, describeMcpTool, toToolResult } from './toolDefinition';

describe('MCP tool definition', () => {
  describe('describeMcpTool', () => {
    it('names the tool after its server and keeps its parameters', () => {
      const described = describeMcpTool('github', {
        name: 'search_issues', description: 'Search issues',
        inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: ['integer', 'null'] } }, required: ['query'] },
        annotations: { readOnlyHint: true },
      });
      expect(described).toEqual({
        name: 'github__search_issues', description: 'Search issues', externalEffect: 'none',
        inputSchema: { type: 'object', required: ['query'], properties: {
          query: { type: 'string', description: '' }, limit: { type: 'integer', description: '' },
        } },
      });
    });

    it('treats a tool without the read-only mark as a write', () => {
      expect(describeMcpTool('github', { name: 'create_issue', inputSchema: { type: 'object' } }))
        .toMatchObject({ name: 'github__create_issue', description: '', externalEffect: 'always' });
    });
  });

  describe('coerceNumericArgs', () => {
    it('turns a quoted number into a number where the schema asks for one', () => {
      const tool = describeMcpTool('browser', { name: 'select_tab', inputSchema: { type: 'object', properties: { tabId: { type: 'number' }, label: { type: 'string' } } } });
      expect(coerceNumericArgs(tool, { tabId: '12', label: '12' })).toEqual({ tabId: 12, label: '12' });
      const unchanged = { tabId: 'first' };
      expect(coerceNumericArgs(tool, unchanged)).toBe(unchanged);
    });
  });

  describe('toToolResult', () => {
    it('joins text blocks and keeps every block when an image is present', () => {
      expect(toToolResult({ content: [{ type: 'text', text: 'one' }, { type: 'resource', text: 'two' }] }))
        .toBe('one\n{"type":"resource","text":"two"}');
      expect(toToolResult({ content: [{ type: 'image', data: 'AAAA' }, { type: 'text', text: 'chart' }] })).toEqual([
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
        { type: 'text', text: 'chart' },
      ]);
      expect(toToolResult({})).toBe('{}');
    });
  });
});
