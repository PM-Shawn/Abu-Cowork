import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { invoke } from '@tauri-apps/api/core';
import { RuntimeSuspended } from '@/core/agent/runtimeContinuation';
import type { RuntimeHost } from '@/core/agent/runtimeHost';
import { llmCall } from '@/core/llm/llmCall';
import { PERMISSION_MODES } from '@/core/permissions/permissionMode';
import { setSkillNamePolicy } from '@/core/skill/skillNamePolicy';
import { currentRuntimeHost, runtimeHostContext } from '../../../../sidecar/src/runtimeHostContext';
import { createLibrary } from '../../daemon/library';
import { TransferRegistry } from '../../link/transfers';
import { testStore } from '../../testing/fixtures';
import type { DaemonChannel, DaemonParams } from '../daemonChannel';
import { createEnvFiles } from './envFiles';
import { currentLibraryDraft, runDraftCommand } from './libraryDraft';
import { createSavedResults } from './savedResults';
import { createWorkerLibraryTools, createWorkerSkillEvalTools } from './workerLibraryTools';
import { createWorkerToolInvoker, type WorkerToolInvokerOptions } from './workerToolInvoker';

vi.mock('@/core/llm/llmCall', () => ({ llmCall: vi.fn(async () => ({ text: '', toolCalls: [] })) }));

// The replacements that scripts/build-worker.mjs makes for the worker.
vi.mock('@tauri-apps/plugin-fs', () => import('./workerResourceFs'));
vi.mock('@tauri-apps/plugin-http', () => import('./workerHttp'));
vi.mock('@/core/skill/skillFolder', () => import('./workerSkillFolder'));
vi.mock('@/core/skill/skillNamePolicy', () => import('../../../../sidecar/src/shims/skillNamePolicyRun'));
vi.mock('@/core/skill/organizationSkillPolicy',() => import('./workerSkillPolicy'));
vi.mock('@/core/tools/helpers/libraryHost', () => import('./workerLibraryHost'));
vi.mock('@tauri-apps/api/path', () => ({
  homeDir: async () => currentRuntimeHost()!.directories.homeDir,
  appDataDir: async () => currentRuntimeHost()!.directories.appDataDir,
  resolveResource: async (name: string) => join(currentRuntimeHost()!.directories.resourceDir, name),
  resolve: async (...parts: string[]) => join(...parts),
}));

const skill = (name: string, body = 'Write short notes.') => `---\nname: ${name}\ndescription: Keeps ${name}\n---\n${body}\n`;
const expert = (name: string, body = 'You write.') => `---\nname: ${name}\ndescription: Writes texts\n---\n${body}\n`;

describe('the tools that write the library of a cloud task', () => {
  let fixture: ReturnType<typeof testStore>;
  let library: ReturnType<typeof createLibrary>;
  let projectKey: string | null;
  let beforeCommit: (() => void) | undefined;
  let answers: Record<string, unknown>;
  const reloadExperts = vi.fn(async () => {});
  const request = vi.fn(async (method: string, params: unknown): Promise<unknown> => {
    if (method === 'library.result') return library.commitResult('r', params as DaemonParams<'library.result'>);
    if (method === 'library.commit') {
      beforeCommit?.();
      return library.commitFiles({ runId: 'r', conversationId: 'c', projectKey }, params as DaemonParams<'library.commit'>);
    }
    if (method in answers) {
      const answer = answers[method];
      return typeof answer === 'function' ? answer(params) : answer;
    }
    throw new Error(`Unexpected request: ${method}`);
  });
  const daemon = { request } as unknown as Pick<DaemonChannel, 'request'>;
  const at = (path: string) => join(fixture.store.dataDir, 'home', '.abu', path);
  const read = (path: string) => readFileSync(at(path), 'utf8');

  function put(path: string, text: string) {
    mkdirSync(dirname(at(path)), { recursive: true });
    writeFileSync(at(path), text);
  }
  const host = () => ({
    runId: 'r', conversationId: 'c', memoryProjectKey: projectKey,
    directories: { homeDir: join(fixture.store.dataDir, 'home'), appDataDir: fixture.store.dataDir, resourceDir: join(fixture.store.dataDir, 'resources') },
    resourceFiles: {
      exists: async (path: string) => existsSync(path), readDir: async () => [],
      readTextFile: async (path: string) => { throw Object.assign(new Error(`No such file: ${path}`), { code: 'ENOENT' }); },
    },
  }) as unknown as RuntimeHost;
  function run(name: string, input: Record<string, unknown>, toolCallId = 'call') {
    const tool = createWorkerLibraryTools(daemon, 'r', () => ({ host: host(), reloadExperts })).find(item => item.name === name)!;
    return Promise.resolve(tool.execute(input, { toolCallId })).then(String);
  }
  const create = (name: string, extra: Record<string, unknown> = {}) => ({
    action: 'create', name, frontmatter: { description: `Keeps ${name}` }, content: 'Write short notes.', ...extra,
  });

  beforeEach(() => {
    setSkillNamePolicy(() => true);
    fixture = testStore();
    projectKey = null;
    beforeCommit = undefined;
    answers = {};
    request.mockClear();
    reloadExperts.mockClear();
    fixture.store.db.exec(`INSERT INTO conversations (id, title, location, location_epoch, workspace_kind, permission_mode, model, status, created_at, updated_at)
      VALUES ('c', 't', 'cloud', 1, 'empty', 'standard', '{}', 'running', 1, 1)`);
    fixture.store.db.exec("INSERT INTO runs(id,conversation_id,source,state) VALUES('r','c','user','finished')");
    library = createLibrary(fixture.store, new TransferRegistry(fixture.clock), () => undefined as never);
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      const draft = currentLibraryDraft();
      if (!draft) throw new Error(`Unexpected command: ${command}`);
      return runDraftCommand(draft, command, args as Record<string, unknown>);
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    fixture.dispose();
  });

  it('saves a skill of a task without a project for every task, also one the model proposes', async () => {
    const answer = JSON.parse(await run('skill_manage', create('notes', { agent_proposed: true })));

    expect(answer).toMatchObject({ success: true });
    expect(answer.message).toContain('next message');
    expect(answer.notice_card).toBeUndefined();
    expect(read('skills/notes/SKILL.md')).toContain('Write short notes.');
    expect(existsSync(at('skills/drafts'))).toBe(false);
    expect(reloadExperts).toHaveBeenCalledOnce();
  });

  it('saves a skill of a project with that project, and a proposal as its draft', async () => {
    projectKey = 'p2_mine';
    expect(JSON.parse(await run('skill_manage', create('notes')))).toMatchObject({ success: true });
    const proposed = JSON.parse(await run('skill_manage', create('ideas', { agent_proposed: true }), 'call-2'));

    expect(proposed.notice_card).toBeDefined();
    expect(existsSync(at('projects/p2_mine/skills/notes/SKILL.md'))).toBe(true);
    expect(existsSync(at('projects/p2_mine/skills/drafts/ideas/SKILL.md'))).toBe(true);
    expect(existsSync(at('skills'))).toBe(false);
  });

  it('changes and deletes a skill', async () => {
    put('skills/notes/SKILL.md', skill('notes'));
    expect(JSON.parse(await run('skill_manage', { action: 'patch', name: 'notes', old_string: 'short', new_string: 'long' }))).toMatchObject({ success: true });
    expect(read('skills/notes/SKILL.md')).toContain('Write long notes.');

    expect(JSON.parse(await run('skill_manage', { action: 'delete', name: 'notes' }, 'call-2'))).toMatchObject({ success: true });
    expect(existsSync(at('skills/notes/SKILL.md'))).toBe(false);
  });

  it('writes nothing when the tool refuses', async () => {
    put('agents/writer/AGENT.md', expert('writer'));

    expect(JSON.parse(await run('skill_manage', { action: 'patch', name: 'absent', old_string: 'a', new_string: 'b' }))).toMatchObject({ success: false });
    expect(await run('save_agent', { name: 'writer', content: expert('writer', 'Changed.') }, 'call-2')).toMatch(/already exists/);

    expect(read('agents/writer/AGENT.md')).toContain('You write.');
    expect(request.mock.calls.some(([method]) => method === 'library.commit')).toBe(false);
  });

  it('starts again from what another device wrote while the tool worked', async () => {
    put('skills/notes/SKILL.md', skill('notes'));
    beforeCommit = () => { beforeCommit = undefined; put('skills/notes/SKILL.md', skill('notes', 'Write short notes. Add a date.')); };

    await run('skill_manage', { action: 'patch', name: 'notes', old_string: 'short', new_string: 'long' });

    expect(read('skills/notes/SKILL.md')).toContain('Write long notes. Add a date.');
  });

  it('says so when the files keep changing, and leaves them as they are', async () => {
    put('skills/notes/SKILL.md', skill('notes'));
    let edits = 0;
    beforeCommit = () => put('skills/notes/SKILL.md', skill('notes', `Write short notes. ${++edits}`));

    expect(await run('skill_manage', { action: 'patch', name: 'notes', old_string: 'short', new_string: 'long' })).toMatch(/^Error: /);

    expect(edits).toBe(3);
    expect(read('skills/notes/SKILL.md')).toContain('Write short notes. 3');
    expect(reloadExperts).not.toHaveBeenCalled();
  });

  it('gives a step that runs again the answer it had, and writes once', async () => {
    const input = { name: 'writer', content: expert('writer') };
    const first = await run('save_agent', input);
    put('agents/writer/AGENT.md', expert('writer', 'Edited since.'));

    expect(await run('save_agent', input)).toBe(first);
    expect(read('agents/writer/AGENT.md')).toContain('Edited since.');
  });

  it('leaves contents that are staged already as they are: an accepted write can still need them', async () => {
    const folder = join(fixture.store.dataDir, 'library-staging', 'r');
    const staged = () => readdirSync(folder).map(name => [name, statSync(join(folder, name)).ino]);
    // The file of an expert holds the time it was made.
    vi.useFakeTimers({ toFake: ['Date'] });
    const input = { name: 'writer', content: expert('writer') };
    beforeCommit = () => { throw new Error('The server stopped'); };
    await expect(run('save_agent', input)).rejects.toThrow('The server stopped');
    const first = staged();
    expect(first).toHaveLength(1);

    let second: ReturnType<typeof staged> | undefined;
    beforeCommit = () => { second = staged(); };
    await run('save_agent', input, 'call-2');

    expect(second).toEqual(first);
    expect(read('agents/writer/AGENT.md')).toContain('You write.');
  });

  it('replaces an expert only when asked to, and writes the personality', async () => {
    await run('save_agent', { name: 'writer', content: expert('writer') });
    await run('save_agent', { name: 'writer', content: expert('writer', 'You write long texts.'), overwrite: true }, 'call-2');
    await run('update_soul', { content: 'Be brief.' }, 'call-3');

    expect(read('agents/writer/AGENT.md')).toContain('You write long texts.');
    expect(read('SOUL.md')).toBe('Be brief.\n');
  });

  it('runs calls that arrive together one after the other', async () => {
    const results = await Promise.all(['one', 'two', 'three'].map(name => run('skill_manage', create(name), name)));

    for (const result of results) expect(JSON.parse(result)).toMatchObject({ success: true });
    for (const name of ['one', 'two', 'three']) expect(existsSync(at(`skills/${name}/SKILL.md`))).toBe(true);
  });

  it('installs a downloaded skill through the server', async () => {
    const body = Buffer.from(zipSync({ 'notes/SKILL.md': strToU8(skill('notes')) })).toString('base64');
    answers['env.fetch'] = { status: 200, headers: { 'content-type': 'application/zip' }, body, truncated: false };

    expect(JSON.parse(await run('skill_manage', { action: 'install', source: 'https://skills.example/notes.zip' }))).toMatchObject({ success: true });

    expect(request).toHaveBeenCalledWith('env.fetch', expect.objectContaining({ toolUseId: 'call', method: 'GET', url: 'https://skills.example/notes.zip' }));
    expect(read('skills/notes/SKILL.md')).toContain('Write short notes.');
    expect(existsSync(at('skill-staging'))).toBe(false);
  });

  it('answers with the reason when a download is refused or too large', async () => {
    answers['env.fetch'] = { status: 200, headers: {}, body: '', truncated: true };

    expect(JSON.parse(await run('skill_manage', { action: 'install', source: 'https://skills.example/notes.zip' }))).toMatchObject({ success: false });
    expect(existsSync(at('skills'))).toBe(false);
  });

  it('tries out a skill saved in this run', async () => {
    await run('skill_manage', create('notes'));
    const [trigger] = createWorkerSkillEvalTools(() => ({ host: host(), reloadExperts }));

    await trigger.execute({ skill_name: 'notes', skill_description: 'Tried text', queries: [{ query: 'Note this', should_trigger: 'true' }] }, { toolCallId: 'call-2' });
    await run('skill_manage', create('ideas'), 'call-3');
    await trigger.execute({ skill_name: 'notes', skill_description: 'Tried text', queries: [{ query: 'Note this', should_trigger: 'true' }] }, { toolCallId: 'call-4' });

    const [first, second] = vi.mocked(llmCall).mock.calls.map(([call]) => String(call.system));
    expect(first).toContain('**notes**: Tried text');
    expect(first).not.toContain('Keeps ideas');
    expect(second).toContain('**ideas**: Keeps ideas');
  });

  describe('the person\'s approval', () => {
    let decision: { decision: string; reason?: string } | null;
    const waits: Record<string, unknown>[] = [];

    function call(name: string, input: Record<string, unknown>, options: Partial<WorkerToolInvokerOptions> = {}, toolCallId = 'call') {
      const { invoker } = createWorkerToolInvoker({
        daemon, env: createEnvFiles(daemon), savedResults: createSavedResults('/data/results'), conversationId: 'c', runId: 'r',
        skills: () => { throw new Error('Unexpected activation'); }, signal: new AbortController().signal, permissionMode: () => 'autonomous',
        experts: () => { throw new Error('Unexpected delegation'); }, deviceTools: [], serverTools: [], goalChanged: () => {},
        plan: () => { throw new Error('Unexpected plan'); }, library: () => ({ host: host(), reloadExperts }), labsFlag: () => true, ...options,
      });
      return runtimeHostContext.run(host(), () => invoker.executeAnyTool(name, input, undefined, undefined, { toolCallId }));
    }
    const writer = { name: 'writer', content: expert('writer') };

    beforeEach(() => {
      decision = null;
      waits.length = 0;
      answers['approvals.lookup'] = () => decision;
      answers['wait.enter'] = (params: Record<string, unknown>) => { waits.push(params); return { ok: true }; };
    });

    it.each([
      ['save_agent', writer, 'save_agent (new expert): writer'],
      ['skill_manage', create('notes', { agent_proposed: true }), 'skill_manage (create): notes'],
      ['update_soul', { content: 'Be brief.' }, 'update_soul'],
      ['manage_scheduled_task', { action: 'create', name: 'Report' }, 'manage_scheduled_task (create)'],
      ['manage_trigger', { action: 'delete', trigger_id: 't' }, 'manage_trigger (delete)'],
    ])('asks before %s in every permission mode, and writes only after a yes', async (name, input, summary) => {
      for (const mode of PERMISSION_MODES) {
        await expect(call(name, input, { permissionMode: () => mode })).rejects.toBeInstanceOf(RuntimeSuspended);
      }
      expect(waits).toHaveLength(3);
      expect(waits[0]).toMatchObject({ kind: 'approval', toolUseId: 'call', detail: { toolName: name, summary, level: 'warn' } });

      decision = { decision: 'deny', reason: 'Not now' };
      expect(await call(name, input)).toContain('Not now');
      for (const path of ['skills', 'agents', 'SOUL.md']) expect(existsSync(at(path))).toBe(false);
      expect(request.mock.calls.map(([method]) => method).filter(method => /commit|automations/.test(method))).toEqual([]);
    });

    it('writes after a yes, and a step that runs again needs no second one', async () => {
      decision = { decision: 'allow' };
      const first = await call('save_agent', writer);
      decision = null;

      expect(await call('save_agent', writer)).toBe(first);
      expect(waits).toEqual([]);
    });

    it('asks again when an expert of that name appears before the answer', async () => {
      await expect(call('save_agent', writer)).rejects.toBeInstanceOf(RuntimeSuspended);
      put('agents/writer/AGENT.md', expert('writer'));
      await expect(call('save_agent', writer)).rejects.toBeInstanceOf(RuntimeSuspended);

      const [before, after] = waits.map(wait => wait.detail as { summary: string; inputDigest: string });
      expect(after.summary).not.toBe(before.summary);
      expect(after.inputDigest).not.toBe(before.inputDigest);
    });

    it('asks nothing for a skill of the project or for a list', async () => {
      projectKey = 'p2_mine';
      answers['automations.schedules'] = [];

      expect(JSON.parse(String(await call('skill_manage', create('notes'))))).toMatchObject({ success: true });
      expect(await call('manage_scheduled_task', { action: 'list' })).toEqual(expect.any(String));
      await expect(call('skill_manage', { action: 'install', name: 'cooper', source: 'cooper' }, {}, 'call-2')).rejects.toBeInstanceOf(RuntimeSuspended);
    });

    it.each([
      { version: 1, source: 'trigger', capability: 'safe_tools' },
      { version: 1, source: 'trigger', capability: 'read_tools' },
      { version: 1, source: 'scheduler', capability: 'scheduled', allowedTools: ['save_agent'] },
    ] satisfies WorkerToolInvokerOptions['ceiling'][])('is never asked for in a run nobody watches (ceiling %#)', async ceiling => {
      decision = { decision: 'allow' };
      expect(await call('save_agent', writer, { ceiling })).toEqual(expect.any(String));
      expect(waits).toEqual([]);
      expect(existsSync(at('agents'))).toBe(false);
    });

    it('answers input of a wrong shape with the reason, before it asks', async () => {
      expect(await call('save_agent', { name: 'writer' })).toMatch(/^Error executing tool "save_agent": .*content/);
      expect(waits).toEqual([]);
    });
  });
});
