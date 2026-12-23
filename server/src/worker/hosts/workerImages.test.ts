import { describe, expect, it, vi } from 'vitest';
import { WORKER_ERROR_CODES } from '@abu/protocol/worker';
import { DaemonRequestError, type DaemonChannel } from '../daemonChannel';
import { createWorkerEditImageTool, createWorkerGenerateImageTool, generateImageTargets } from './workerImages';

type Answers = Partial<Record<string, (params: Record<string, unknown>) => unknown>>;

function setup(answers: Answers) {
  const all: Answers = { 'ops.begin': () => ({ kind: 'execute', opId: 'op' }), 'ops.complete': () => ({ ok: true }), ...answers };
  const request = vi.fn(async (method: string, params: Record<string, unknown>) => all[method]!(params));
  const daemon = { request } as unknown as Pick<DaemonChannel, 'request'>;
  const context = { toolCallId: 'toolu_01ABCDEFGHIJKL' };
  return {
    methods: () => request.mock.calls.map(([method]) => method),
    sent: (method: string) => request.mock.calls.find(([name]) => name === method)?.[1],
    generate: (input: Record<string, unknown>) => createWorkerGenerateImageTool(daemon).execute(input, context),
    edit: (input: Record<string, unknown>) => createWorkerEditImageTool(daemon).execute(input, context),
  };
}

describe('generate_image in a cloud task', () => {
  it('names the saved picture in the line the preview card reads', async () => {
    const { generate, sent, methods } = setup({ 'image.generate': () => ({ references: 1, revisedPrompt: 'a tabby cat' }) });
    const result = await generate({ prompt: 'a cat', save_path: 'out/cat.png', reference_images: ['in/a.png', 'https://example.org/b.png'] }) as string;
    expect(result.split('\n')[0]).toContain('/workspace/out/cat.png');
    expect(result).toContain('a tabby cat');
    expect(sent('image.generate')).toEqual({
      toolUseId: 'toolu_01ABCDEFGHIJKL', prompt: 'a cat', style: 'vivid', output: { root: 'workspace', path: 'out/cat.png' },
      references: [{ shown: 'in/a.png', path: { root: 'workspace', path: 'in/a.png' } }, { url: 'https://example.org/b.png' }],
    });
    expect(methods()).toEqual(['ops.begin', 'image.generate', 'ops.complete']);
  });

  it('chooses the same file name for the same call', async () => {
    const paths = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      const { generate, sent } = setup({ 'image.generate': () => ({ references: 0 }) });
      await generate({ prompt: 'a cat' });
      paths.push(sent('image.generate')!.output);
    }
    expect(paths[0]).toEqual({ root: 'workspace', path: 'abu-image-ABCDEFGHIJKL.png' });
    expect(paths[1]).toEqual(paths[0]);
  });

  it.each([
    ['an empty prompt', { prompt: ' ' }],
    ['no prompt', {}],
    ['a place outside the task environment', { prompt: 'a cat', save_path: '/etc/cat.png' }],
    ['a reference outside the task environment', { prompt: 'a cat', reference_images: ['/etc/passwd'] }],
  ])('records no paid operation for %s', async (_, input) => {
    const { generate, methods } = setup({});
    expect(await generate(input)).toEqual(expect.any(String));
    expect(methods()).toEqual([]);
  });

  it('words a refusal of the service, and a request the daemon did not send', async () => {
    const refused = setup({ 'image.generate': () => ({ failure: { kind: 'refused', status: 401, text: 'bad key', model: 'm', hint: 'checkBackend' } }) });
    expect(await refused.generate({ prompt: 'a cat' })).toMatch(/^Error generating image: 401 bad key\n./);
    const denied = setup({ 'image.generate': () => {
      throw new DaemonRequestError('image.generate', WORKER_ERROR_CODES.requestDenied, 'Egress address denied');
    } });
    expect(await denied.generate({ prompt: 'a cat' })).toContain('Egress address denied');
    expect(denied.methods()).toContain('ops.complete');
  });

  it('names what it reads and writes for the limits of a run', () => {
    expect(generateImageTargets({ prompt: 'a', reference_images: ['a.png', 'https://example.org/b.png'], save_path: '/home/abu/c.png' })).toEqual([
      { path: '/workspace/a.png', capability: 'read' }, { path: '/home/abu/c.png', capability: 'write' },
    ]);
    expect(generateImageTargets({ prompt: 'a' })).toEqual([{ path: '/workspace', capability: 'write' }]);
  });
});

describe('edit_image in a cloud task', () => {
  it('sends only the id of the edit and names the saved picture', async () => {
    const { edit, sent } = setup({ 'image.edit': () => ({ saved: '/workspace/first.png' }) });
    expect(await edit({ request_id: 'message-1' })).toContain('/workspace/first.png');
    expect(sent('image.edit')).toEqual({
      toolUseId: 'toolu_01ABCDEFGHIJKL', requestId: 'message-1',
      output: { shown: '/workspace/abu-image-ABCDEFGHIJKL.png', path: { root: 'workspace', path: 'abu-image-ABCDEFGHIJKL.png' } },
    });
  });

  it('tells the model that an edit another call sent is not sent again', async () => {
    const { edit } = setup({ 'image.edit': () => ({ submitted: true }) });
    expect(await edit({ request_id: 'message-1' })).toMatch(/already been submitted/);
  });

  it('records no paid operation without an id', async () => {
    const { edit, methods } = setup({});
    expect(await edit({})).toMatch(/^Error: Invalid image edit/);
    expect(methods()).toEqual([]);
  });
});
