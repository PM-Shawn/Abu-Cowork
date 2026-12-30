import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { testStore } from '../testing/fixtures';
import { createEventLog } from '../link/events';
import { RunService } from './runs';
import { conversationDirectory, RunStateStore } from './runState';
import * as workerProcess from './workerProcess';
import { LocalConnectorDriver, LocalEnvDriver } from './testing/localEnvDriver';
import { enterWait } from './waits';
import { environmentLimits } from '../env/driver';
import { decideInterruptedTurn, type OperationState, type RecoveryTexts } from './recovery';
import { scopedId, workerToolUseId } from '../worker/toolUseId';
import { externalInputDigest } from '../worker/externalOps';

const texts: RecoveryTexts = {
  commandInterrupted: 'COMMAND_INTERRUPTED',
  commandOutputBefore: 'OUTPUT_BEFORE',
  commandNoOutput: 'NO_OUTPUT',
  toolInterrupted: 'TOOL_INTERRUPTED',
  browserPageClosed: 'The browser page closed because the server restarted.',
};

function state(records: Record<string, { input?: Record<string, unknown>; result?: unknown }>, calls: Array<{ id: string; name: string; input?: Record<string, unknown> }>, modelCompleted = true) {
  return {
    version: 1, runId: 'r1', status: 'running',
    loop: { turnCount: 1, turn: { assistantMessageId: 'a1', modelCompleted, calls, records } },
  };
}

function decide(input: ReturnType<typeof state>, operations: Record<string, OperationState> = {}, outputs: Record<string, string> = {}, waits: string[] = []) {
  return decideInterruptedTurn({
    state: input,
    operation: (id) => operations[id],
    waiting: (id) => waits.includes(id),
    commandOutput: (id) => outputs[id],
    texts,
  });
}

function recordOf(result: ReturnType<typeof decide>, id: string): { result?: { result: string; error: boolean } } | undefined {
  return ((result.state.loop as { turn: { records: Record<string, never> } }).turn.records)[id];
}

describe('RunService restart', () => {
  it('looks up a legacy delegated operation even if its provider id resembles a cloud id', () => {
    const id = 'abu_' + 'a'.repeat(36);
    const child = state({ [id]: { input: {} } }, [{ id, name: 'http_fetch' }]).loop;
    const registered = scopedId('expert', 'a1', id);
    const result = decideInterruptedTurn({
      state: { dispatched: { delegate: { ...child, agentRunId: 'expert', messages: [{ id: 'a1' }] } } },
      operation: key => key === registered ? 'completed' : undefined,
      waiting: () => false, commandOutput: () => undefined, texts,
    });
    expect(result.changed).toBe(false);
  });

  it('runs a batch again when one of its experts has saved progress and ends one that has none', () => {
    const calls = [{ id: 'batch', name: 'run_agent_batch' }, { id: 'batch:late', name: 'run_agent_batch' }];
    const parent = state({ batch: { input: {} }, 'batch:late': { input: {} } }, calls);
    const expert = { ...state({}, []).loop, agentRunId: 'expert', messages: [{ id: 'a1', cloudToolIds: true }] };
    const result = decideInterruptedTurn({ state: { ...parent, dispatched: { 'batch:1': expert } }, texts,
      operation: () => undefined, waiting: () => false, commandOutput: () => undefined });
    expect(recordOf(result, 'batch')?.result).toBeUndefined();
    expect(recordOf(result, 'batch:late')?.result).toMatchObject({ result: texts.toolInterrupted });
  });

  it('uses the saved expert ids for operations, waits, closed pages and command output', () => {
    const parent = state({ delegate: { input: {} } }, [{ id: 'delegate', name: 'delegate_to_agent' }]);
    const identify = workerToolUseId('c', 'r1');
    const calls = ['http_fetch', 'ask_user_question', 'abu-browser__click', 'run_command']
      .map((name, index) => ({ id: identify('a1', index, 'call_0', 'expert'), name }));
    const [op, ask, page, cmd] = calls.map(call => call.id);
    const records = Object.fromEntries(calls.map(call => [call.id, { input: {} }]));
    const expert = { ...state(records, calls).loop, agentRunId: 'expert', messages: [{ id: 'a1', cloudToolIds: true }] };
    const recover = (saved: Record<string, unknown>) => decideInterruptedTurn({
      state: saved, texts,
      operation: id => id === op ? 'started' : undefined, waiting: id => id === ask,
      closedBrowserPage: id => id === page ? texts.browserPageClosed : undefined,
      commandOutput: id => id === cmd ? 'partial' : undefined,
    });
    const result = recover({ ...parent, dispatched: { delegate: expert } });
    expect(result.uncertain).toEqual([op]);
    expect(recordOf(result, 'delegate')?.result).toBeUndefined();
    expect(result.state.dispatched).toMatchObject({ delegate: { turn: { records: {
      [ask]: expect.not.objectContaining({ result: expect.anything() }),
      [page]: { result: { id: page, result: texts.browserPageClosed } },
      [cmd]: { result: { id: cmd, result: expect.stringContaining('partial') } },
    } } } });
    expect(recover({ subagent: expert }).uncertain).toEqual([op]);
  });

  // `running`: the previous server committed `wait.enter` and stopped before the run became `waiting`.
  it.each([['running', true], ['waiting', true], ['waiting', false]] as const)(
    'cancels a browser wait whose page the restart closed and continues the %s run (settings synced: %s)', async (status, initiallySynced) => {
    vi.useFakeTimers();
    const fixture = testStore();
    const { store } = fixture;
    const started = Promise.withResolvers<void>();
    const spawn = vi.spyOn(workerProcess, 'spawnWorker').mockImplementation(() => {
      const exited = Promise.withResolvers<number>();
      return { exited: exited.promise, running: () => true, stderr: () => '', notify: () => {},
        kill: async () => { exited.resolve(-1); return -1; },
        request: async method => {
          if (method === 'worker.start') started.resolve();
          return { ok: true };
        } };
    });
    let service: RunService | undefined;
    const driver = new LocalEnvDriver(join(fixture.dir.path, 'env'));
    try {
      store.db.exec(`INSERT INTO conversations (id,title,location,status,permission_mode,model,created_at,updated_at)
        VALUES ('c','Task','cloud','running','standard','{}',0,0)`);
      store.db.prepare("INSERT INTO runs (id,conversation_id,source,state,env_state,end_texts,recovery_texts) VALUES ('r','c','user','running','paused',?,?)")
        .run(JSON.stringify({ notifyDone: 'Done', notifyFailed: 'Failed', catchupTaskName: 'Task' }), JSON.stringify(texts));
      // The run that saved a step owns the environment it started in.
      const environment = await driver.create('c');
      await environment.refreshSkills({ dataDir: store.dataDir, resourceDir: fixture.dir.path, runId: 'r' });
      await environment.pause();
      store.db.prepare("INSERT INTO task_environments (env_id,conversation_id,options,state) VALUES ('c','c',?,'ready')").run(JSON.stringify({
        workspace: { kind: 'empty', id: 'c' }, imageVersion: 'fixture', imageKind: 'task', limits: environmentLimits(4 * 2 ** 30),
      }));
      mkdirSync(join(conversationDirectory(store.dataDir, 'c'), 'runs'), { recursive: true });
      writeFileSync(join(conversationDirectory(store.dataDir, 'c'), 'runs', 'r.json'), JSON.stringify({ message: 'Buy it', hidden: false }));
      const states = new RunStateStore(store);
      await states.save('c', 'r', 0, state({ signin: { input: {} } }, [{ id: 'signin', name: 'abu-browser__click', input: {} }]));
      enterWait(store, { runId: 'r', conversationId: 'c', kind: 'login', toolUseId: 'signin',
        detail: { origin: 'https://shop.example', site: 'shop.example', targetId: 'page' } });
      store.db.prepare('UPDATE runs SET state=? WHERE id=?').run(status, 'r');
      const events = createEventLog(store);
      let synced: boolean = initiallySynced;
      service = await RunService.start({ store, events: () => events, envDriver: driver,
        imageVersion: 'fixture', cpus: 2, totalMemoryBytes: 4 * 2 ** 30, workerPath: '', resourceDir: fixture.dir.path,
        settings: () => synced ? { revision: 1, settings: { language: 'en-US' } } : undefined, deviceTools: () => [],
        connectors: () => [], connectorDriver: async () => new LocalConnectorDriver(join(fixture.dir.path, 'connector-env')),
        egress: () => { throw new Error('Unexpected network request'); } });
      if (!synced) {
        expect(service.run('r').state).toBe('queued');
        synced = true;
        service.settingsSynced();
      }
      await started.promise;
      expect(store.db.prepare("SELECT state,json_extract(detail,'$.reason') AS reason FROM approvals").get())
        .toEqual({ state: 'cancelled', reason: 'serverRestarted' });
      expect(service.run('r')).toMatchObject({ state: 'running', waiting_for: null });
      // The desktop drops the prompt once the run is no longer waiting.
      expect(events.since(0).filter(event => event.type === 'run.state').map(event => (event.payload as { state: string }).state))
        .toEqual(['queued', 'running']);
      expect((await states.load('c', 'r'))?.state.loop).toMatchObject({ turn: { records: { signin: {
        result: { error: true, result: 'The browser page closed because the server restarted.' },
      } } } });
    } finally {
      await service?.halt();
      spawn.mockRestore();
      fixture.dispose();
      vi.useRealTimers();
    }
  });
});

describe('decideInterruptedTurn', () => {
  it.each(['loop', 'subagent', 'dispatched', 'legacy'])('preserves a matching answer in %s only for the prepared input', location => {
    const name = 'ask_user_question';
    const input = { questions: [{ question: 'Source?' }] };
    const loop = state({ ask: { input } }, [{ id: 'ask', name, input: { questions: [] } }]).loop;
    const id = location === 'legacy' ? scopedId('expert', 'a1', 'ask') : 'ask';
    const saved = location === 'dispatched' || location === 'legacy'
      ? { dispatched: { delegate: { ...loop, agentRunId: 'expert', messages: [{ id: 'a1', cloudToolIds: location !== 'legacy' }] } } }
      : { [location]: loop };
    const recover = (digest: string) => decideInterruptedTurn({
      state: saved, texts, operation: () => undefined, waiting: () => false, commandOutput: () => undefined,
      answered: (key, call) => key === id && call.toolName === name && call.inputDigest === digest,
    });
    expect(recover(externalInputDigest(input)).changed).toBe(false);
    expect(recover(externalInputDigest({ questions: [] })).changed).toBe(true);
  });

  it('leaves an external operation recorded as completed without a result, so ops.begin hands back the stored one', () => {
    const decision = decide(state({ send: { input: { to: 'a@b.c' } } }, [{ id: 'send', name: 'send_mail' }]), { send: 'completed' });
    expect(decision).toMatchObject({ changed: false, uncertain: [] });
    expect(recordOf(decision, 'send')?.result).toBeUndefined();
  });

  it('marks an external operation that only started as uncertain, for the person to settle', () => {
    const decision = decide(state({ send: { input: { to: 'a@b.c' } } }, [{ id: 'send', name: 'send_mail' }]), { send: 'started' });
    expect(decision).toMatchObject({ changed: false, uncertain: ['send'] });
  });

  it('writes "the server restarted, the command was interrupted" with the output received so far for a command that had its input', () => {
    const decision = decide(state({ cmd: { input: { command: 'make' } } }, [{ id: 'cmd', name: 'run_command' }]), {}, { cmd: 'PARTIAL_OUTPUT' });
    expect(decision.changed).toBe(true);
    expect(recordOf(decision, 'cmd')?.result).toMatchObject({ error: true, result: 'COMMAND_INTERRUPTED\nOUTPUT_BEFORE\nPARTIAL_OUTPUT' });
    const silent = decide(state({ cmd: { input: { command: 'make' } } }, [{ id: 'cmd', name: 'run_command' }]));
    expect(recordOf(silent, 'cmd')?.result?.result).toBe('COMMAND_INTERRUPTED\nNO_OUTPUT');
  });

  it('writes "interrupted" for any other tool that had its input', () => {
    const decision = decide(state({ write: { input: { path: 'a.txt' } } }, [{ id: 'write', name: 'write_file' }]));
    expect(recordOf(decision, 'write')?.result).toMatchObject({ error: true, result: 'TOOL_INTERRUPTED' });
  });

  it('gives an interrupted browser call the failed status the run reads, and no other tool a status', () => {
    const decision = decide(state({ look: { input: { tabId: 1 } }, write: { input: { path: 'a.txt' } } },
      [{ id: 'look', name: 'abu-browser__snapshot' }, { id: 'write', name: 'write_file' }]));
    expect(recordOf(decision, 'look')?.result).toMatchObject({ error: true, result: 'TOOL_INTERRUPTED', metadata: { resultIsError: true } });
    expect(recordOf(decision, 'write')?.result).not.toHaveProperty('metadata');
    const closed = decideInterruptedTurn({ state: state({ press: { input: { tabId: 1 } } }, [{ id: 'press', name: 'abu-browser__click' }]),
      operation: () => undefined, waiting: () => false, closedBrowserPage: () => texts.browserPageClosed, commandOutput: () => undefined, texts });
    expect(recordOf(closed, 'press')?.result).toMatchObject({ error: true, metadata: { resultIsError: true } });
  });

  it('writes nothing for a tool that had no input, which runs on resume as usual', () => {
    const decision = decide(state({}, [{ id: 'read', name: 'read_file' }]));
    expect(decision).toMatchObject({ changed: false, uncertain: [] });
    expect(recordOf(decision, 'read')).toBeUndefined();
  });

  it('keeps the results the step already has', () => {
    const done = { id: 'read', result: 'FILE_TEXT', error: false, duration: 3 };
    const decision = decide(state({ read: { input: { path: 'a' }, result: done }, cmd: { input: { command: 'x' } } },
      [{ id: 'read', name: 'read_file' }, { id: 'cmd', name: 'run_command' }]));
    expect(recordOf(decision, 'read')?.result).toEqual(done);
    expect(recordOf(decision, 'cmd')?.result?.result).toContain('COMMAND_INTERRUPTED');
  });

  it('leaves a tool that waits for an approval to the approval, while a command beside it gets "interrupted"', () => {
    const decision = decide(state({ rm: { input: { command: 'rm x' } }, cmd: { input: { command: 'make' } } },
      [{ id: 'rm', name: 'run_command' }, { id: 'cmd', name: 'run_command' }]), {}, {}, ['rm']);
    expect(recordOf(decision, 'rm')?.result).toBeUndefined();
    expect(recordOf(decision, 'cmd')?.result?.result).toContain('COMMAND_INTERRUPTED');
  });

  it('changes nothing when the model request itself was cut off, which resume sends again', () => {
    const input = state({}, [], false);
    expect(decide(input)).toEqual({ state: input, changed: false, uncertain: [] });
    const noTurn = { version: 1, loop: { turnCount: 0 } };
    expect(decideInterruptedTurn({ state: noTurn, operation: () => undefined, waiting: () => false, commandOutput: () => undefined, texts }).changed).toBe(false);
  });
});
