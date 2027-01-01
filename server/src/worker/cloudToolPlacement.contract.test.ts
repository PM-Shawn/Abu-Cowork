import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { beforeAll, expect, it, vi } from 'vitest';
import type { RuntimeHost } from '@/core/agent/runtimeHost';
import { runtimeHostContext } from '../../../sidecar/src/runtimeHostContext';
import { LABS_TODOS_INBOX } from '@/core/labs/registry';
import { builtinDeviceTools } from '../daemon/localStep';
import { testDir, testStore } from '../testing/fixtures';
import { createDaemonChannel } from './daemonChannel';
import { registerBuiltinTools } from '@/core/tools/builtins';
import { toolRegistry } from '@/core/tools/registry';
import { cloudToolPlacement } from '@/core/tools/cloudToolPlacement';
import { decideToolUnderRunPermissionCeiling } from '@/core/permissions/runPermissionCeiling';
import { createEnvFiles } from './hosts/envFiles';
import { createSavedResults } from './hosts/savedResults';
import { createWorkerToolInvoker, type WorkerToolInvokerOptions } from './hosts/workerToolInvoker';

beforeAll(registerBuiltinTools);

function worker(ceiling?: WorkerToolInvokerOptions['ceiling'], daemon: WorkerToolInvokerOptions['daemon'] = {
  request: async (): Promise<never> => { throw new Error('Unexpected request'); },
}, savedResults = '/data/conversations/c/results', options: Partial<WorkerToolInvokerOptions> = {}) {
  return createWorkerToolInvoker({
    daemon, ceiling, env: createEnvFiles(daemon), savedResults: createSavedResults(savedResults), conversationId: 'c', runId: 'r',
    skills: () => { throw new Error('Unexpected activation'); },
    signal: new AbortController().signal, permissionMode: () => 'standard',
    experts: () => { throw new Error('Unexpected delegation'); }, deviceTools: [], serverTools: [], goalChanged: () => {},
    plan: () => { throw new Error('Unexpected plan'); },
    library: () => { throw new Error('Unexpected library'); }, labsFlag: () => true, ...options,
  }).invoker;
}

function toolChannel() {
  const fatal = vi.fn();
  const write = vi.fn((message: unknown) => {
    const { id, method } = message as { id: string; method: string };
    channel.receive({ id, result: method === 'web.search' ? { results: [] } : [] });
  });
  const channel = createDaemonChannel({ fatal, write });
  const invoker = worker(undefined, channel);
  const execute = (name: string, input: Record<string, unknown>) =>
    invoker.executeAnyTool(name, input, undefined, undefined, { toolCallId: 'call' });
  return { fatal, write, execute };
}

it.each([
  ['web_search', { query: '' }],
  ['web_search', { query: '   ' }],
  ['web_search', { query: 4 }],
  ['web_search', { query: 'x'.repeat(2049) }],
  ['web_search', { query: 'ok', market: 'm'.repeat(65) }],
  ['web_search', { query: 'ok', market: false }],
  ['web_search', { query: 'ok', freshness: 'f'.repeat(33) }],
  ['web_search', { query: 'ok', freshness: 3 }],
  ['recall', { query: 'word '.repeat(257) }],
  ['recall', { query: 'x'.repeat(2049) }],
  ['recall', { query: 'İ'.repeat(1025) }],
  ['recall', { query: 3 }],
] as const)('rejects invalid %s text before sending request %#', async (name, input) => {
  const { fatal, write, execute } = toolChannel();
  const dir = testDir();
  try {
    const host = { directories: { appDataDir: dir.path }, memoryProjectKey: null } as RuntimeHost;
    const [result] = await runtimeHostContext.run(host, () => Promise.allSettled([execute(name, input)]));
    expect(fatal).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: 'fulfilled', value: expect.stringMatching(/^Error: .*query/) });
    await execute('web_search', { query: 'retry' });
    expect(write).toHaveBeenCalledOnce();
  } finally { dir.remove(); }
});

it.each([
  ['web_search', 'count', 2.5, 2], ['web_search', 'count', 80, 20],
  ['recall', 'limit', 2.5, 2], ['recall', 'limit', -3, 1], ['recall', 'limit', 0, 1],
  ['recall', 'limit', 'many', 10], ['recall', 'limit', 101, 100],
] as const)('sends an integer for %s %s=%s', async (name, key, value, expected) => {
  const { fatal, write, execute } = toolChannel();
  const dir = testDir();
  try {
    const host = { directories: { homeDir: dir.path, appDataDir: dir.path }, memoryProjectKey: null } as RuntimeHost;
    const [result] = await runtimeHostContext.run(host, () => Promise.allSettled([execute(name, { query: 'notes', [key]: value })]));
    expect(fatal).not.toHaveBeenCalled();
    expect(result.status).toBe('fulfilled');
    expect(write).toHaveBeenCalledWith(expect.objectContaining({ params: expect.objectContaining({ [key]: expected }) }));
  } finally { dir.remove(); }
});

it('classifies exactly the registered builtins', () => {
  expect(Object.keys(cloudToolPlacement).sort()).toEqual(toolRegistry.getAll().map(t => t.name).sort());
});

it('offers every cloud builtin and no computer builtin', () => {
  const { store, dispose } = testStore();
  try {
    store.db.prepare(`INSERT INTO devices(id,public_key,name,type,platform,app_version,protocol_version,paired_at,last_seen_at)
      VALUES('d','k','Office','desktop','darwin','1',2,1,1)`).run();
    const deviceTools = builtinDeviceTools(store, 'c').filter(tool => tool.name !== 'read_device_file');
    const names = worker(undefined, undefined, undefined, { deviceTools }).getAllTools().map(t => t.name);
    const cloud = Object.entries(cloudToolPlacement).filter(([, value]) => value === 'cloud').map(([name]) => name);
    expect(names.sort()).toEqual(cloud.sort());
  } finally { dispose(); }
});

it('offers the to-do tool only while its experiment is on', async () => {
  const labsFlag = vi.fn(() => false);
  const invoker = worker(undefined, undefined, undefined, { labsFlag });
  expect(invoker.getAllTools().some(tool => tool.name === 'create_todo')).toBe(false);
  expect(await invoker.executeAnyTool('create_todo', { title: 'Call Ann' }, undefined, undefined, { toolCallId: 'call' })).toContain('Unknown tool');
  expect(labsFlag).toHaveBeenCalledWith(LABS_TODOS_INBOX);
});

it.each(['use_skill', 'read_skill_file', 'skill_view', 'read_memory', 'recall', 'update_memory', 'web_search'])(
  'applies the desktop ceilings to %s', async name => {
    for (const ceiling of [
      { version: 1, source: 'trigger', capability: 'read_tools' },
      { version: 1, source: 'trigger', capability: 'safe_tools' },
      { version: 1, source: 'scheduler', capability: 'scheduled', allowedTools: [name] },
      { version: 1, source: 'trigger', capability: 'custom', allowedTools: [name] },
      { version: 1, source: 'trigger', capability: 'custom', allowedTools: ['read_file'] },
    ] satisfies WorkerToolInvokerOptions['ceiling'][]) {
      const invoker = worker(ceiling);
      const decision = decideToolUnderRunPermissionCeiling(ceiling, name, {});
      expect(invoker.getAllTools().some(t => t.name === name)).toBe(decision.decision === 'allow');
      if (decision.decision === 'deny') {
        expect(await invoker.executeAnyTool(name, {}, undefined, undefined, { toolCallId: 'id' })).toBe(decision.reason);
      }
    }
  },
);

it('offers read_file as the computer does', () => {
  const offered = worker().getAllTools().find(tool => tool.name === 'read_file')!;
  const local = toolRegistry.get('read_file')!;
  expect(offered.description).toBe(local.description);
  expect(offered.inputSchema).toEqual(local.inputSchema);
});

it('runs a command that carries a purpose and sends only the command to the environment', async () => {
  const request = vi.fn(async (method: string) => method === 'env.exec'
    ? { stdout: 'notes.txt\n', stderr: '', exitCode: 0, timedOut: false, truncated: false } : null);
  const invoker = worker(undefined, { request } as unknown as WorkerToolInvokerOptions['daemon']);
  const result = await invoker.executeAnyTool('run_command', { command: 'ls', purpose: 'List the files' }, undefined, undefined, { toolCallId: 'call' });
  expect(result).toContain('notes.txt');
  const sent = request.mock.calls.filter(([method]) => method === 'env.exec');
  expect(sent).toHaveLength(1);
  expect(JSON.stringify(sent[0])).not.toContain('List the files');
});

it('processes a picture of the task folder, with relative paths, and words what it refuses', async () => {
  const entries = new Map([['in/a.png', await sharp({ create: { width: 20, height: 10, channels: 3, background: 'red' } }).png().toBuffer()]]);
  const request = vi.fn(async (_method: string, params: { op: string; path: { path: string }; data?: string }) => {
    if (params.op === 'read') return { data: entries.get(params.path.path)!.toString('base64') };
    if (params.op === 'write') entries.set(params.path.path, Buffer.from(params.data!, 'base64'));
    return params.op === 'list' ? { entries: [{ name: 'out', kind: 'directory' }] } : { ok: true };
  });
  const invoker = worker(undefined, { request } as unknown as WorkerToolInvokerOptions['daemon']);
  const call = (input: Record<string, unknown>) => invoker.executeAnyTool('process_image', input, undefined, undefined, { toolCallId: 'call' });
  const resized = await call({ input_path: 'in/a.png', output_path: 'out/b.png', action: 'resize', width: 5, height: 6 });
  expect(resized).toContain('/workspace/out/b.png');
  expect(await sharp(entries.get('out/b.png')).metadata()).toMatchObject({ format: 'png', width: 5, height: 6 });
  expect(await call({ input_path: 'in/a.png', output_path: '/etc/b.png', action: 'convert' })).toMatch(/^Error/);
  expect(await call({ input_path: '/etc/passwd', output_path: 'out/c.png', action: 'convert' })).toMatch(/^Error/);
  expect([...entries.keys()]).toEqual(['in/a.png', 'out/b.png']);
});

it.each([undefined, { version: 1, source: 'trigger', capability: 'read_tools' }] satisfies WorkerToolInvokerOptions['ceiling'][])(
  'reads a saved result with the file tools and refuses to change it (ceiling %#)', async ceiling => {
    const dir = testDir();
    try {
      const file = join(dir.path, 'long.txt');
      writeFileSync(file, 'first\nsecond match\n');
      const invoker = worker(ceiling, undefined, dir.path);
      const call = (name: string, input: Record<string, unknown>) => invoker.executeAnyTool(name, input, undefined, undefined, { toolCallId: 'call' });
      expect(await call('read_file', { path: file, offset: 1, limit: 1 })).toContain('second match');
      expect(await call('search_files', { path: file, pattern: 'second' })).toContain('second match');
      expect(await call('write_file', { path: file, content: 'edit' })).toMatch(/^Error/);
      expect(await call('read_file', { path: join(dir.path, '..', 'messages.jsonl') })).toMatch(/^Error/);
      expect(readFileSync(file, 'utf8')).toBe('first\nsecond match\n');
    } finally { dir.remove(); }
  },
);

it('offers recall as the computer does', () => {
  const offered = worker().getAllTools().find(tool => tool.name === 'recall')!;
  const local = toolRegistry.get('recall')!;
  expect(offered.description).toBe(local.description);
  expect(offered.inputSchema).toEqual(local.inputSchema);
});

it('refuses unknown tools', async () => {
  expect(await worker().executeAnyTool('unknown', {})).toContain('Unknown tool');
});

it('keeps the desktop search marker and count limits', async () => {
  const { createWebSearchTool } = await import('@/core/tools/definitions/webTools');
  const results = [{ title: 'Office', url: 'https://example.org/', snippet: 'Notes', source: 'example.org' }];
  const tool = createWebSearchTool(async (query, options) => {
    expect(query).toBe('notes');
    expect(options).toMatchObject({ count: 20, market: 'zh-CN' });
    return { results };
  });
  expect(await tool.execute({ query: 'notes', count: 99 })).toContain(`<!--SEARCH_JSON:${JSON.stringify(results)}-->`);
});

it.each(['../other/secret', '/other/secret', '..\\other\\secret'])('rejects supporting paths outside the skill: %s', async path => {
  const { createSkillTools } = await import('@/core/tools/definitions/skillTools');
  const tools = createSkillTools(() => ({
    source: {
      getSkill: () => undefined, getAvailableSkills: () => [], isBlockedByPolicy: () => false,
      listSupportingFiles: async () => [], loadSupportingFile: async () => { throw new Error('Unexpected read'); },
    },
    activate: () => {},
  }));
  expect(await tools.readSkillFileTool.execute({ skill_name: 'demo', path })).toMatch(/^Error/);
  expect(await tools.skillViewTool.execute({ name: 'demo', file_path: path })).toMatch(/^Error/);
});
