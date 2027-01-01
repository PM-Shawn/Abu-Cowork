import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { LLMAdapter } from '../llm/adapter';
import { memoryRequestAdapter } from './requestMemory';

const chat = vi.fn<LLMAdapter['chat']>().mockResolvedValue(undefined);
const send = () => memoryRequestAdapter({ chat }, null, async () => 'prompt').chat([], { model: 'test', apiKey: '' }, () => {});

beforeEach(() => {
  chat.mockClear();
  vi.mocked(invoke).mockReset().mockRejectedValue(new Error('No memory version'));
});
afterEach(() => { vi.unstubAllGlobals(); });

it('sends from a web page, which has no desktop shell and no memories', async () => {
  vi.stubGlobal('window', {});
  await send();
  expect(chat).toHaveBeenCalledOnce();
  expect(invoke).not.toHaveBeenCalled();
});

it.each([
  ['the desktop window', { __TAURI_INTERNALS__: {} }],
  ['a process without a window', undefined],
])('sends nothing from %s when the memory version cannot be read', async (_, window) => {
  vi.stubGlobal('window', window);
  await expect(send()).rejects.toThrow('No memory version');
  expect(chat).not.toHaveBeenCalled();
});
