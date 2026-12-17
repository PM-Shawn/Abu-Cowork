import type { Act, DeepPartial, DeviceId, OpKind, Sequence, Start, Step, WorldView } from './sequence.ts';

// The named cases of the cloud conversation rules. Each is data alone: the starting data, the actions, the
// answers and views expected at each point, and the branch points. `runner.ts` runs them on the model; a
// runner on the real server and on Electron main runs the same sequences.
export const CASES: Sequence[] = [];

let currentGroup = '';

function group(name: string, body: () => void): void {
  currentGroup = name;
  body();
}

type Steps = Array<Step | Step[]>;

function add(name: string, start: Start, ...steps: Steps): void {
  CASES.push({ group: currentGroup, name, start, steps: steps.flat() });
}

const NONE: Start = { conversation: 'none' };
const local = (...held: string[]): Start => ({ conversation: 'localOnA', held });
/** The same, with attachment files on the messages in `attached`. */
const localWithFiles = (attached: string[], ...held: string[]): Start => ({ conversation: 'localOnA', held, attached });

// ---- Steps ----

const act = (a: Act): Step => ({ do: a });
type EventType = 'takeSlot' | 'prepFail' | 'grant' | 'writeBegin' | 'writeFile' | 'writeCommit' | 'runEnd' | 'goalNext' | 'moveReady' | 'moveFail' | 'backup' | 'restore' | 'undoRestore' | 'restart';
const ev = (type: EventType): Step => act({ t: 'event', event: { type } });
const advance = (by: number): Step => act({ t: 'event', event: { type: 'advance', by } });
const removeDevice = (device: DeviceId): Step => act({ t: 'event', event: { type: 'removeDevice', device } });
const pair = (device: DeviceId): Step => act({ t: 'event', event: { type: 'pair', device } });
const connect = (d: DeviceId, to: 'home' | 'away' | 'off'): Step => act({ t: 'connect', d, to });
const raw = (d: DeviceId, body: Extract<Act, { t: 'raw' }>['body']): Step => act({ t: 'raw', d, body });
const serve = (n: number): Step => act({ t: 'serve', n });
const reply = (n: number): Step => act({ t: 'reply', n });
const drive = (d: DeviceId): Step => act({ t: 'drive', d });
/** A whole exchange: the computer's next request, the server's answer, and the computer's handling of it. */
const x = (d: DeviceId): Step => ({ exchange: d, answer: 'arrives' });
/** A request whose answer is lost. */
const lost = (d: DeviceId): Step => ({ exchange: d, answer: 'lost' });
/** A request the server decides; the answer stays on its way. */
const ask = (d: DeviceId): Step => ({ exchange: d, answer: 'inFlight' });
const upload = (d: DeviceId): Step => ({ upload: d });
const look = (d: DeviceId): Step => ({ look: d });
const sync = (d: DeviceId, kind: 'list' | 'read' | 'mirror' | 'reclaim'): Step => ({ sync: d, kind });
const bind = (label: string, at: string): Step => ({ bind: label, at });
const see = (view: DeepPartial<WorldView>): Step => ({ expect: { view } });
const notSee = (view: DeepPartial<WorldView>): Step => ({ expect: { notView: view } });
const eq = (at: string, equals: unknown): Step => ({ expect: { at, equals } });
const unavailable = (a: Act): Step => ({ expect: { unavailable: a } });
const save = (name: string): Step => ({ expect: { save: name } });
const compare = (name: string, at: string, is: 'greater' | 'same' | 'different', savedAt?: string): Step => ({ expect: { compare: name, at, savedAt, is } });
const branch = (...steps: Steps): Step => ({ branch: steps.flat() });
const settle: Step = { settle: true };
const exchangeIfOpen = (d: DeviceId, op: OpKind): Step => ({ exchangeIfOpen: d, op });

const okIs = (outcome: Record<string, unknown>): Step => see({ answer: { type: 'ok', outcome } });
const given = (...messageIds: string[]) => messageIds.map((messageId) => ({ messageId, attachments: false, skipped: false }));
/** Inputs of a package that wait for the user on the computer that takes them. */
const waiting = (...messageIds: string[]) => messageIds.map((messageId) => ({ messageId, attachments: false, skipped: true }));

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

// ---- Starting sequences ----

/** The worker registers a write, writes the file and commits it. */
const write: Step[] = [ev('writeBegin'), ev('writeFile'), ev('writeCommit')];
/** The active input gets its slot and its permit, the worker writes, and the run ends. */
const runToEnd: Step[] = [ev('takeSlot'), ev('grant'), ...write, ev('runEnd')];
/** A created a cloud task; the input `$M` waits and its run has no slot. */
const created: Step[] = [act({ t: 'create', d: 'A' }), bind('$M', 'A.lastMessage'), x('A')];
/** The same, with the answer to the create request lost. */
const createdLost: Step[] = [act({ t: 'create', d: 'A' }), bind('$M', 'A.lastMessage'), lost('A')];
/** A cloud conversation whose first run has ended. */
const idle: Step[] = [...created, ...runToEnd];
/** A's cloud task whose run has its permit. */
const cloudTaskRunning: Step[] = [...created, ev('takeSlot'), ev('grant')];
/** From `local('M1', 'M2')`: A handed the conversation to the cloud; M1 has a run and no slot. */
const twoQueued: Step[] = [act({ t: 'toCloud', d: 'A', folder: false }), x('A')];
/** A cloud conversation whose first run has ended, with a message `$m` of A too large for one part of a snapshot waiting. */
const largeWaiting: Step[] = [...idle, act({ t: 'followUp', d: 'A', attach: false, large: true }), bind('$m', 'A.lastMessage'), x('A')];

const followUp = (d: DeviceId, label: string, attach = false): Step[] => [act({ t: 'followUp', d, attach }), bind(label, `${d}.lastMessage`)];
const largeFollowUp = (d: DeviceId, label: string): Step[] => [act({ t: 'followUp', d, attach: false, large: true }), bind(label, `${d}.lastMessage`)];

/** The computer asks to move the conversation back and receives the package. */
const downloadPackage = (d: DeviceId): Step[] => [act({ t: 'moveBack', d }), x(d), ev('moveReady'), x(d)];
/** The completion of a received package, and the acknowledgement of the inputs it handed over, when it handed any. */
const completeMove = (d: DeviceId): Step[] => [x(d), exchangeIfOpen(d, 'toDevice')];
/** A whole move back: request, package, completion and the acknowledgement of the inputs. */
const moveBack = (d: DeviceId): Step[] => [...downloadPackage(d), ...completeMove(d)];

group('confirmed counterexamples C1–C35', () => {
  add(
    'C1: a revoke after the input moved to another computer is committed',
    NONE,
    createdLost,
    look('B'),
    downloadPackage('B'),
    save('package'),
    compare('package', 'B.open.toDevice.packageVersion', 'same', 'server.move.packageVersion'),
    eq('B.open.toDevice.manifest', given('$M')),
    x('B'),
    x('B'),
    compare('package', 'B.copy.installedPackage', 'same', 'B.open.toDevice.packageVersion'),
    act({ t: 'runHere', d: 'A' }),
    x('A'),
    okIs({ revoke: 'committed' }),
    eq('A.execs', {}),
    eq('A.messages.0.mark', 'elsewhere'),
    settle,
    eq('starts.$M', 1),
    eq('A.execs', {}),
  );

  add(
    'C2: a stop and a move completion repeated after their receipts expired replay their recorded outcomes',
    NONE,
    created,
    look('A'),
    look('B'),
    branch(
      act({ t: 'stop', d: 'B' }),
      lost('B'),
      okIs({ stopped: true }),
      see({ server: { paused: true, inputs: { $M: { state: 'queued', hasBody: true } } } }),
      advance(25 * HOUR),
      ask('B'),
      see({ answer: { type: 'ok', replayed: true, outcome: { stopped: true } } }),
      reply(0),
    ),
    branch(
      ...downloadPackage('B'),
      lost('B'),
      okIs({ move: 'completed' }),
      // The server keeps the content; the computer has stored nothing yet.
      see({ server: { inputs: { $M: { state: 'handed', holder: 'B', received: false, hasBody: true } } } }),
      eq('B.held', []),
      advance(25 * HOUR),
      ask('B'),
      see({ answer: { type: 'ok', replayed: true, outcome: { move: 'completed' } } }),
      reply(0),
      see({ B: { held: [{ messageId: '$M' }] }, server: { inputs: { $M: { received: false } } } }),
      save('handed'),
      x('B'),
      see({ server: { inputs: { $M: { received: true, hasBody: false } } } }),
      compare('handed', 'server.contentRevision', 'greater'),
      act({ t: 'returnInput', d: 'A', messageId: '$M' }),
      x('A'),
      okIs({ revoke: 'committed' }),
      eq('A.returned', []),
    ),
  );

  add(
    'C3: a create repeated after another computer deleted the conversation does not bring it back',
    NONE,
    createdLost,
    look('B'),
    act({ t: 'deleteConversation', d: 'B' }),
    x('B'),
    x('A'),
    see({ answer: { type: 'ok', replayed: true, now: { deleted: true } }, server: { writer: { at: 'deleted' } }, A: { copy: { linked: false } } }),
    eq('server.inputOrder', ['$M']),
  );

  add(
    'C4: a send that arrives after its revoke is terminated',
    NONE,
    idle,
    followUp('A', '$m'),
    drive('A'),
    act({ t: 'returnOp', d: 'A' }),
    drive('A'),
    serve(1),
    okIs({ revoke: 'neverReceived' }),
    serve(0),
    eq('answer', { type: 'error', code: 'requestTerminated' }),
    reply(0),
    reply(0),
    see({ A: { returned: [{ messageId: '$m' }] }, server: { run: null } }),
    settle,
    see({ server: { inputs: { $M: { freshStarts: 1 }, $m: { freshStarts: 0 } } } }),
  );

  add(
    'C5: revoking a create that never started keeps a conversation another computer wrote to',
    NONE,
    created,
    ev('takeSlot'),
    ev('prepFail'),
    see({ server: { inputs: { $M: { state: 'unstarted' } } } }),
    look('B'),
    followUp('B', '$n'),
    x('B'),
    ev('takeSlot'),
    ev('grant'),
    look('A'),
    act({ t: 'returnInput', d: 'A', messageId: '$M' }),
    x('A'),
    okIs({ revoke: 'withdrawn', conversation: 'kept' }),
    see({ server: { run: { messageId: '$n', phase: 'running' } } }),
  );

  add(
    'C6: a second revoke after a lost one repeats that the input was committed',
    NONE,
    createdLost,
    ev('takeSlot'),
    ev('grant'),
    act({ t: 'deleteConversation', d: 'A' }),
    lost('A'),
    okIs({ revoke: 'committed', conversation: 'removed' }),
    bind('$create', 'A.first.createTask.requestId'),
    raw('A', { kind: 'revokeInput', requestId: 'second', messageId: '$M', sourceKind: 'create', sourceRequestId: '$create', mode: 'ifNotCommitted' }),
    okIs({ revoke: 'committed' }),
    settle,
    eq('A.execs', {}),
    eq('A.copy', null),
  );

  add(
    'C7: cancelling a move back whose completion was lost finds it completed and installs the package',
    NONE,
    idle,
    followUp('A', '$m'),
    x('A'),
    downloadPackage('A'),
    lost('A'),
    see({ server: { writer: { at: 'device', device: 'A' } } }),
    act({ t: 'cancelMove', d: 'A' }),
    x('A'),
    okIs({ move: 'completed' }),
    see({ server: { closedMoves: [{ end: 'completed' }] }, A: { copy: { writable: true }, held: [{ messageId: '$m' }] } }),
    save('installed'),
    compare('installed', 'A.copy.installedPackage', 'same', 'server.closedMoves.0.packageVersion'),
    x('A'),
  );

  add(
    'C8: a move request that arrives after its revoke is terminated',
    NONE,
    idle,
    act({ t: 'moveBack', d: 'A' }),
    drive('A'),
    act({ t: 'cancelMove', d: 'A' }),
    drive('A'),
    serve(1),
    serve(0),
    eq('answer', { type: 'error', code: 'requestTerminated' }),
    eq('server.move', null),
    reply(0),
    reply(0),
    see({ A: { allClosed: true } }),
  );

  add(
    'C9: a handoff that arrives after its revoke and a delete creates nothing',
    local('M1'),
    act({ t: 'toCloud', d: 'A', folder: false }),
    drive('A'),
    act({ t: 'cancelToCloud', d: 'A' }),
    act({ t: 'deleteConversation', d: 'A' }),
    drive('A'),
    serve(1),
    reply(0),
    see({ A: { held: [{ messageId: 'M1' }] } }),
    x('A'),
    serve(0),
    eq('answer', { type: 'error', code: 'requestTerminated' }),
    eq('server.inputOrder', []),
    eq('server.run', null),
    eq('A.copy', null),
  );

  add(
    'C10: removing the computer that asked for a move back frees the conversation',
    NONE,
    idle,
    downloadPackage('A'),
    removeDevice('A'),
    eq('server.move', null),
    see({ server: { closedMoves: [{ end: 'superseded' }] } }),
    look('B'),
    followUp('B', '$n'),
    x('B'),
    okIs({ result: 'accepted' }),
    runToEnd,
    see({ server: { inputs: { $n: { state: 'done' } } } }),
  );

  add(
    'C11: revoking an offered input ends the move back, and the input runs once, on its sender',
    NONE,
    createdLost,
    look('B'),
    downloadPackage('B'),
    see({ server: { inputs: { $M: { state: 'offered' } } } }),
    act({ t: 'runHere', d: 'A' }),
    x('A'),
    okIs({ revoke: 'withdrawn' }),
    see({ A: { open: { localRun: { state: 'permit' } } } }),
    act({ t: 'localStart', d: 'A' }),
    act({ t: 'localFinish', d: 'A' }),
    x('B'),
    okIs({ move: 'superseded' }),
    see({ server: { inputs: { $M: { state: 'withdrawn' } } } }),
    settle,
    eq('starts.$M', 1),
    eq('A.execs.$M', 1),
  );

  add(
    'C12: a withdrawn input stays withdrawn when the move back is cancelled or expires',
    NONE,
    createdLost,
    look('B'),
    downloadPackage('B'),
    act({ t: 'runHere', d: 'A' }),
    x('A'),
    branch(
      act({ t: 'cancelMove', d: 'B' }),
      x('B'),
      okIs({ move: 'superseded' }),
      see({ server: { inputs: { $M: { state: 'withdrawn', freshStarts: 0 } } } }),
      settle,
      see({ server: { inputs: { $M: { freshStarts: 0 } } } }),
    ),
    branch(advance(DAY), see({ server: { inputs: { $M: { state: 'withdrawn', freshStarts: 0 } } } }), settle, see({ server: { inputs: { $M: { freshStarts: 0 } } } })),
  );

  add(
    'C13: revoking a create with `always` keeps a conversation in which another computer set a goal',
    NONE,
    createdLost,
    ev('takeSlot'),
    ev('grant'),
    raw('B', { kind: 'goalSet', requestId: 'g1', messageId: 'G' }),
    okIs({ result: 'accepted' }),
    act({ t: 'deleteConversation', d: 'A' }),
    x('A'),
    okIs({ revoke: 'committed', conversation: 'kept' }),
    see({ server: { goal: 'set', writer: { at: 'cloud' } }, A: { copy: { linked: true } } }),
  );

  add(
    'C14: a paused queue waits for the user and then starts every input once, in order',
    local('M1', 'M2'),
    twoQueued,
    raw('B', { kind: 'pause', requestId: 'p1' }),
    eq('server.run', null),
    unavailable({ t: 'event', event: { type: 'takeSlot' } }),
    see({ server: { inputs: { M1: { state: 'queued' } } } }),
    branch(settle, see({ server: { inputs: { M1: { state: 'queued' } } } })),
    raw('B', { kind: 'continue', requestId: 'c1' }),
    runToEnd,
    runToEnd,
    see({ server: { ledger: ['M1', 'M2'], inputs: { M1: { freshStarts: 1 }, M2: { freshStarts: 1 } } } }),
  );

  add(
    'C15: revoking a send that never started leaves the run of a later message alone',
    NONE,
    idle,
    followUp('A', '$m'),
    x('A'),
    ev('takeSlot'),
    ev('prepFail'),
    look('B'),
    followUp('B', '$n'),
    x('B'),
    ev('takeSlot'),
    ev('grant'),
    look('A'),
    eq('A.copy.run', '$n'),
    act({ t: 'returnInput', d: 'A', messageId: '$m' }),
    x('A'),
    okIs({ revoke: 'withdrawn' }),
    see({ server: { run: { messageId: '$n', phase: 'running' } } }),
  );

  add(
    'C16: the second of two move requests gets a recorded refusal, also when repeated',
    NONE,
    idle,
    look('B'),
    act({ t: 'moveBack', d: 'A' }),
    act({ t: 'moveBack', d: 'B' }),
    x('A'),
    lost('B'),
    okIs({ result: 'refused', reason: 'moving' }),
    save('refusal'),
    x('B'),
    see({ answer: { type: 'ok', replayed: true }, B: { first: { toDevice: { closed: true } } } }),
    compare('refusal', 'answer.outcome', 'same'),
  );

  add(
    'C17: a move back that fails resumes the held run and stays failed',
    NONE,
    cloudTaskRunning,
    act({ t: 'moveBack', d: 'A' }),
    x('A'),
    see({ server: { run: { phase: 'held' } } }),
    bind('$move', 'A.open.toDevice.requestId'),
    ev('moveReady'),
    x('A'),
    ev('moveFail'),
    see({ server: { run: { phase: 'queued' } } }),
    x('A'),
    okIs({ move: 'failed' }),
    raw('A', { kind: 'revokeMove', requestId: 'again', targetRequestId: '$move' }),
    okIs({ move: 'failed' }),
    ev('takeSlot'),
    ev('grant'),
    ev('runEnd'),
    see({ server: { inputs: { $M: { state: 'done', freshStarts: 1 } } } }),
  );

  add(
    'C18: a send during a move back waits and is refused once the conversation has left the cloud',
    NONE,
    idle,
    downloadPackage('A'),
    look('B'),
    followUp('B', '$n'),
    ask('B'),
    eq('answer', { type: 'error', code: 'busy' }),
    reply(0),
    see({ B: { open: { followUp: { state: 'asked' } } } }),
    completeMove('A'),
    x('B'),
    okIs({ result: 'refused', reason: 'notInCloud' }),
    notSee({ server: { inputs: { $n: {} } } }),
    see({ B: { open: { followUp: { state: 'refused' } } } }),
  );

  add(
    'C19: a stop leaves every waiting input paused in the server queue while a move back hands them over',
    local('M1', 'M2'),
    twoQueued,
    branch(
      look('A'),
      act({ t: 'stop', d: 'A' }),
      x('A'),
      okIs({ stopped: true }),
      eq('A.held', []),
      see({ server: { paused: true, inputs: { M1: { state: 'queued' }, M2: { state: 'queued' } } } }),
      settle,
    ),
    branch(look('B'), downloadPackage('B'), eq('server.move.manifest', given('M1', 'M2')), eq('B.open.toDevice.manifest', given('M1', 'M2')), settle),
  );

  add(
    'C20: an input whose preparation failed stays readable and can be withdrawn',
    NONE,
    idle,
    followUp('A', '$m'),
    x('A'),
    ev('takeSlot'),
    ev('prepFail'),
    look('A'),
    see({ server: { inputs: { $m: { state: 'unstarted' } } }, A: { copy: { inputs: [{ messageId: '$m', state: 'unstarted', content: true }] } } }),
    act({ t: 'returnInput', d: 'A', messageId: '$m' }),
    x('A'),
    okIs({ revoke: 'withdrawn' }),
    see({ A: { returned: [{ messageId: '$m' }] } }),
  );

  add(
    'C21: an input revoked while it was preparing never starts',
    NONE,
    idle,
    followUp('A', '$m'),
    x('A'),
    ev('takeSlot'),
    look('A'),
    see({ server: { inputs: { $m: { state: 'preparing' } } } }),
    act({ t: 'returnInput', d: 'A', messageId: '$m' }),
    x('A'),
    okIs({ revoke: 'withdrawn' }),
    unavailable({ t: 'event', event: { type: 'grant' } }),
    settle,
    see({ server: { inputs: { $m: { freshStarts: 0 } } } }),
  );

  add(
    'C22: a snapshot read in parts is one version, and a write in between makes the copy read again',
    NONE,
    idle,
    largeFollowUp('A', '$m'),
    x('A'),
    sync('B', 'list'),
    sync('B', 'read'),
    see({ B: { reading: { received: 1 } } }),
    save('reading'),
    ev('takeSlot'),
    ev('grant'),
    write,
    sync('B', 'read'),
    compare('reading', 'B.copy.version', 'same', 'B.reading.version'),
    see({ B: { copy: { inputs: [{ messageId: '$m' }] } } }),
    sync('B', 'list'),
    compare('reading', 'B.listed.contentRevision', 'greater', 'B.reading.version.contentRevision'),
    sync('B', 'read'),
    eq('B.copy.ledger', ['$M', '$m']),
  );

  add(
    'C23: a tool result that changes no message count still changes the content version',
    NONE,
    cloudTaskRunning,
    write,
    look('A'),
    save('read'),
    compare('read', 'A.copy.version.seq', 'same', 'server.seq'),
    compare('read', 'A.copy.version.contentRevision', 'same', 'server.contentRevision'),
    write,
    eq('server.ledger', ['$M']),
    compare('read', 'server.contentRevision', 'greater', 'A.copy.version.contentRevision'),
    sync('A', 'list'),
    sync('A', 'read'),
    save('again'),
    compare('again', 'A.copy.version.contentRevision', 'same', 'server.contentRevision'),
  );

  /** A moved the conversation back together with a message `$m` that had not started. */
  const movedBackWithMessage: Step[] = [
    ...idle,
    ...followUp('A', '$m'),
    x('A'),
    ...moveBack('A'),
    see({ A: { openList: [], held: [{ messageId: '$m' }] } }),
    save('moved'),
    compare('moved', 'A.copy.installedPackage', 'same', 'server.closedMoves.0.packageVersion'),
  ];

  add(
    'C24: a handed input given back with the conversation runs once, in the cloud',
    NONE,
    movedBackWithMessage,
    act({ t: 'toCloud', d: 'A', folder: false }),
    x('A'),
    see({ server: { inputs: { $m: { state: 'queued', holder: null, hasBody: true } } } }),
    runToEnd,
    settle,
    eq('starts.$m', 1),
    eq('A.execs', {}),
  );

  add(
    'C25: a handed input that ran on the computer is done when the conversation goes back',
    NONE,
    movedBackWithMessage,
    act({ t: 'dispatchHeld', d: 'A' }),
    act({ t: 'localStart', d: 'A' }),
    act({ t: 'localFinish', d: 'A' }),
    act({ t: 'toCloud', d: 'A', folder: false }),
    x('A'),
    see({ server: { inputs: { $m: { state: 'done' } } } }),
    settle,
    eq('starts.$m', 1),
  );

  add(
    'C26: a create repeated before and after its receipt expired finds the conversation deleted',
    NONE,
    createdLost,
    look('B'),
    act({ t: 'deleteConversation', d: 'B' }),
    x('B'),
    bind('$create', 'A.first.createTask.requestId'),
    x('A'),
    see({ answer: { type: 'ok', now: { deleted: true } } }),
    advance(25 * HOUR),
    raw('A', { kind: 'create', requestId: '$create', messageId: '$M', digest: '$M', attachments: false }),
    see({ answer: { type: 'ok', replayed: true, now: { deleted: true } } }),
    sync('A', 'list'),
    // The cloud list has no task; the message stays in a conversation of this computer alone.
    see({ A: { listed: { exists: false }, copy: { linked: false, writable: true } } }),
    eq('A.messages.0.mark', 'notRun'),
  );

  add(
    'C27: a new conversation is synced, synced again and handed to the cloud',
    local(),
    sync('A', 'mirror'),
    see({ server: { writer: { at: 'device', device: 'A', valid: true } } }),
    sync('A', 'mirror'),
    see({ server: { writer: { at: 'device', device: 'A', valid: true } } }),
    act({ t: 'toCloud', d: 'A', folder: false }),
    x('A'),
    okIs({ result: 'accepted' }),
    eq('server.writer', { at: 'cloud', fromBackup: false }),
  );

  /** A backup taken while the conversation was in the cloud is restored after A moved it back. */
  const restoredAfterMoveBack: Step[] = [...idle, ev('backup'), ...moveBack('A'), ev('restore'), connect('A', 'home'), connect('B', 'home')];

  add(
    'C28: after a restore, a reclaim and a move back of another computer exclude each other',
    NONE,
    restoredAfterMoveBack,
    look('B'),
    downloadPackage('B'),
    eq('server.writer', { at: 'cloud', fromBackup: true }),
    branch(
      act({ t: 'resolveCopy', d: 'A', choice: 'useCloud' }),
      look('A'),
      act({ t: 'reclaimHere', d: 'A' }),
      serve(0),
      reply(0),
      see({ server: { closedMoves: [{ device: 'B', end: 'superseded' }] } }),
      x('B'),
      okIs({ move: 'superseded' }),
      see({ server: { writer: { at: 'device', device: 'A', valid: true } } }),
      settle,
    ),
    branch(
      completeMove('B'),
      raw('A', { kind: 'reclaim', requestId: 'late' }),
      okIs({ place: 'elsewhere' }),
      act({ t: 'resolveCopy', d: 'A', choice: 'keepLocal' }),
      see({ server: { writer: { at: 'device', device: 'B', valid: true } } }),
      settle,
    ),
  );

  add(
    'C29: a create withdrawn after another computer deleted the conversation runs once, here',
    NONE,
    createdLost,
    look('B'),
    act({ t: 'deleteConversation', d: 'B' }),
    x('B'),
    act({ t: 'runHere', d: 'A' }),
    x('A'),
    see({ answer: { type: 'ok', outcome: { revoke: 'withdrawn' }, now: { deleted: true } } }),
    act({ t: 'localStart', d: 'A' }),
    act({ t: 'localFinish', d: 'A' }),
    settle,
    eq('starts.$M', 1),
    eq('A.execs.$M', 1),
  );

  add(
    'C30: a delete that arrives after another computer took the conversation is refused',
    NONE,
    idle,
    look('B'),
    downloadPackage('B'),
    act({ t: 'deleteConversation', d: 'A' }),
    drive('A'),
    completeMove('B'),
    serve(0),
    see({ answer: { type: 'ok', outcome: { deletion: 'refused' }, now: { writer: 'other', deleted: false } } }),
    reply(0),
    see({ server: { writer: { at: 'device', device: 'B' } }, A: { copy: { linked: true, writable: false } } }),
  );

  add(
    'C31: removing the computer a restored backup placed the conversation on returns it to the cloud',
    NONE,
    idle,
    moveBack('A'),
    ev('backup'),
    ev('restore'),
    connect('A', 'home'),
    connect('B', 'home'),
    eq('server.writer', { at: 'device', device: 'A', valid: false, fromBackup: true }),
    look('B'),
    save('placed'),
    removeDevice('A'),
    eq('server.writer', { at: 'cloud', fromBackup: true }),
    compare('placed', 'server.seq', 'greater'),
    sync('B', 'list'),
    sync('B', 'read'),
    save('read'),
    compare('read', 'B.copy.version.seq', 'same', 'server.seq'),
  );

  add(
    'C32: a send whose request never arrived uploads its attachments again after they expired',
    NONE,
    idle,
    followUp('A', '$m', true),
    x('A'),
    bind('$send', 'A.open.followUp.requestId'),
    bind('$firstUpload', 'A.open.followUp.beginRequestId'),
    drive('A'),
    act({ t: 'loseRequest', n: 0 }),
    advance(WEEK),
    eq('server.uploads', []),
    ask('A'),
    eq('answer', { type: 'error', code: 'attachmentsGone' }),
    reply(0),
    see({ A: { open: { followUp: { requestId: '$send', state: 'prepared' } } } }),
    notSee({ A: { open: { followUp: { beginRequestId: '$firstUpload' } } } }),
    // The new upload starts once the server has answered the release of the first one.
    unavailable({ t: 'drive', d: 'A' }),
    upload('A'),
    x('A'),
    x('A'),
    okIs({ result: 'accepted' }),
    runToEnd,
    settle,
    eq('starts.$m', 1),
  );

  add(
    'C32: an accepted send repeats its answer after its attachments would have expired',
    NONE,
    idle,
    followUp('A', '$m', true),
    x('A'),
    lost('A'),
    okIs({ result: 'accepted' }),
    advance(WEEK),
    ask('A'),
    see({ answer: { type: 'ok', replayed: true, outcome: { result: 'accepted' } } }),
    eq('server.uploads', [{ conversation: 'this', messageId: '$m', used: true }]),
  );

  add(
    'C33: attachments published for a message that is revoked unsent are removed, and only those',
    NONE,
    idle,
    followUp('A', '$m', true),
    drive('A'),
    act({ t: 'returnOp', d: 'A' }),
    x('A'),
    okIs({ revoke: 'neverReceived' }),
    serve(0),
    eq('answer', { type: 'error', code: 'requestTerminated' }),
    eq('server.uploads', []),
    eq('server.otherFiles', ['other0']),
    see({ A: { returned: [{ messageId: '$m', attachments: true, attachmentsComplete: true }] } }),
  );

  add(
    'C34: a revoke answered `withdrawn` is carried out again on a restored backup',
    NONE,
    createdLost,
    ev('backup'),
    act({ t: 'runHere', d: 'A' }),
    x('A'),
    okIs({ revoke: 'withdrawn' }),
    act({ t: 'localStart', d: 'A' }),
    act({ t: 'localFinish', d: 'A' }),
    ev('restore'),
    see({ server: { inputs: { $M: { state: 'withdrawn', freshStarts: 0 } }, run: null } }),
    settle,
    see({ server: { inputs: { $M: { freshStarts: 0 } } } }),
  );

  add(
    'C35: two large messages that never started are read whole, in several parts',
    NONE,
    idle,
    largeFollowUp('A', '$m'),
    x('A'),
    ev('takeSlot'),
    ev('prepFail'),
    largeFollowUp('A', '$n'),
    x('A'),
    ev('takeSlot'),
    ev('prepFail'),
    sync('B', 'list'),
    sync('B', 'read'),
    // Each large message travels in a part of its own, after the part with everything else.
    see({ B: { reading: { chunks: 3 }, copy: null } }),
    sync('B', 'read'),
    eq('B.copy', null),
    sync('B', 'read'),
    see({
      B: {
        copy: {
          inputs: [
            { messageId: '$m', state: 'unstarted', content: true },
            { messageId: '$n', state: 'unstarted', content: true },
          ],
        },
      },
    }),
  );
});

group('counterexamples the fifth review found missing', () => {
  add(
    'an input that ran before another computer deleted the conversation offers no second run',
    NONE,
    createdLost,
    runToEnd,
    look('B'),
    act({ t: 'deleteConversation', d: 'B' }),
    x('B'),
    act({ t: 'runHere', d: 'A' }),
    x('A'),
    see({ answer: { type: 'ok', outcome: { revoke: 'committed', conversation: 'removed' }, now: { deleted: true } } }),
    eq('A.messages.0.mark', 'cloud'),
    notSee({ A: { first: { localRun: {} } } }),
    unavailable({ t: 'runHere', d: 'A' }),
    settle,
    eq('starts.$M', 1),
  );

  add(
    'a create answered as the application closes links the conversation another computer took',
    NONE,
    createdLost,
    look('B'),
    moveBack('B'),
    // The answer arrives and its conclusion is saved; the application closes before the copy is linked.
    ask('A'),
    act({ t: 'replyQuit', n: 0 }),
    see({ answer: { type: 'ok', replayed: true, now: { writer: 'other' } } }),
    settle,
    see({ A: { copy: { linked: true, writable: false } } }),
    eq('A.messages.0.mark', 'elsewhere'),
    eq('A.execs', {}),
  );

  add(
    'a handoff accepted before another computer deleted the conversation leaves no cloud copy',
    local('M1'),
    act({ t: 'toCloud', d: 'A', folder: false }),
    lost('A'),
    look('B'),
    act({ t: 'deleteConversation', d: 'B' }),
    x('B'),
    x('A'),
    see({ answer: { type: 'ok', replayed: true, outcome: { result: 'accepted' }, now: { deleted: true } } }),
    notSee({ A: { copy: { linked: true } } }),
    settle,
    see({ server: { inputs: { M1: { freshStarts: 0 } } } }),
  );

  add(
    'a cancel repeated after its answer was lost gets the same answer',
    NONE,
    idle,
    act({ t: 'moveBack', d: 'A' }),
    x('A'),
    act({ t: 'cancelMove', d: 'A' }),
    lost('A'),
    okIs({ move: 'cancelled' }),
    x('A'),
    okIs({ move: 'cancelled' }),
    see({ A: { allClosed: true } }),
  );

  add(
    'a message sent while another runs waits and is submitted once that run has ended',
    NONE,
    cloudTaskRunning,
    followUp('A', '$m'),
    ask('A'),
    eq('answer', { type: 'error', code: 'busy' }),
    reply(0),
    eq('server.inputOrder', ['$M']),
    ev('runEnd'),
    x('A'),
    runToEnd,
    settle,
    see({ starts: { $M: 1, $m: 1 }, server: { ledger: ['$m'] } }),
  );

  add(
    'a snapshot that was being read when the conversation was deleted is not installed',
    NONE,
    largeWaiting,
    sync('B', 'list'),
    sync('B', 'read'),
    see({ B: { reading: { received: 1 } } }),
    act({ t: 'deleteConversation', d: 'A' }),
    x('A'),
    sync('B', 'read'),
    see({ B: { copy: null, reading: null, knownDeleted: true } }),
    unavailable({ t: 'read', d: 'B' }),
  );

  add(
    'messages waiting on a computer stay paused after an interruption and go on after a normal end',
    local('M1', 'M2'),
    twoQueued,
    moveBack('A'),
    see({ A: { held: [{ messageId: 'M1', auto: true }, { messageId: 'M2', auto: true }] } }),
    act({ t: 'dispatchHeld', d: 'A' }),
    act({ t: 'localStart', d: 'A' }),
    branch(act({ t: 'quit', d: 'A' }), settle, see({ A: { held: [{ messageId: 'M2', state: 'held', auto: false }] } }), eq('A.execs', { M1: 1 })),
    branch(act({ t: 'localFinish', d: 'A' }), settle, eq('A.held', []), eq('A.execs', { M1: 1, M2: 1 })),
  );

  add(
    'a release of an upload and nothing else is closed unsent on another data line',
    NONE,
    idle,
    act({ t: 'followUp', d: 'A', attach: true }),
    x('A'),
    act({ t: 'returnOp', d: 'A' }),
    x('A'),
    see({ A: { open: { releaseUpload: { asked: false } } } }),
    ev('backup'),
    ev('restore'),
    connect('A', 'home'),
    act({ t: 'driveUpload', d: 'A' }),
    eq('network.requests', []),
    see({ A: { allClosed: true } }),
  );
});

group('the sixteen findings of the fifth review', () => {
  add(
    '1: a run that had its permit resumes after a restart without a second start',
    NONE,
    created,
    branch(
      ev('takeSlot'),
      ev('grant'),
      // One committed write, so the run resumes from a position after the start.
      ...write,
      ev('restart'),
      see({ server: { run: { messageId: '$M', phase: 'queued' }, inputs: { $M: { state: 'started' } } } }),
      ev('takeSlot'),
      ev('grant'),
      see({ server: { run: { phase: 'running' }, inputs: { $M: { freshStarts: 1, launches: ['new', 'resume'] } } } }),
      ev('runEnd'),
      settle,
    ),
    branch(ev('takeSlot'), ev('grant'), ev('restart'), ev('prepFail'), see({ server: { inputs: { $M: { state: 'done', freshStarts: 1 } } } }), settle),
    branch(ev('takeSlot'), ev('restart'), see({ server: { inputs: { $M: { state: 'queued' } } } }), ev('takeSlot'), ev('grant'), see({ server: { inputs: { $M: { freshStarts: 1 } } } })),
  );

  add(
    '2: a stop aborts the preparation without a permit and leaves that input paused in the queue with the waiting ones',
    local('M1', 'M2'),
    twoQueued,
    ev('takeSlot'),
    look('A'),
    see({ server: { inputs: { M1: { state: 'preparing' } } } }),
    act({ t: 'stop', d: 'A' }),
    x('A'),
    okIs({ stopped: true }),
    unavailable({ t: 'event', event: { type: 'grant' } }),
    see({ server: { paused: true, inputs: { M1: { state: 'queued', freshStarts: 0 }, M2: { state: 'queued', freshStarts: 0 } } } }),
    ...downloadPackage('A'),
    // The paused queue waits for the user on the computer that takes it, as it waited in the cloud.
    eq('server.move.manifest', waiting('M1', 'M2')),
    ...completeMove('A'),
    see({ A: { held: [{ messageId: 'M1', auto: false }, { messageId: 'M2', auto: false }] }, server: { inputs: { M1: { freshStarts: 0 } } } }),
  );

  add(
    '3: each waiting message of one handoff is withdrawn by itself',
    local('M1', 'M2'),
    twoQueued,
    look('A'),
    see({ A: { copy: { inputs: [{ sourceKind: 'toCloud' }, { sourceKind: 'toCloud' }] } } }),
    act({ t: 'returnInput', d: 'A', messageId: 'M2' }),
    x('A'),
    okIs({ revoke: 'withdrawn' }),
    see({ server: { inputs: { M1: { state: 'queued' }, M2: { state: 'withdrawn' } } } }),
    act({ t: 'returnInput', d: 'A', messageId: 'M1' }),
    x('A'),
    see({ A: { returned: [{ messageId: 'M2' }, { messageId: 'M1' }] }, server: { writer: { at: 'cloud' } } }),
  );

  add(
    '3: a goal message is withdrawn by itself',
    NONE,
    cloudTaskRunning,
    raw('B', { kind: 'goalSet', requestId: 'g1', messageId: 'G' }),
    raw('B', { kind: 'revokeInput', requestId: 'r1', messageId: 'G', sourceKind: 'goalSet', sourceRequestId: 'g1', mode: 'ifNotCommitted' }),
    okIs({ revoke: 'withdrawn', conversation: 'kept' }),
    see({ server: { run: { messageId: '$M' } } }),
  );

  add(
    '4: after the user kept the conversation on another data line, the old delete is never sent',
    NONE,
    createdLost,
    act({ t: 'deleteConversation', d: 'A' }),
    branch(
      connect('A', 'away'),
      act({ t: 'resolve', d: 'A', op: 'createTask', choice: 'keep' }),
      see({ A: { first: { revoke: { closed: true } } } }),
      connect('A', 'home'),
      settle,
      see({ server: { writer: { at: 'cloud' }, commands: ['create'] }, A: { copy: { linked: true } } }),
    ),
    branch(
      drive('A'),
      act({ t: 'loseRequest', n: 0 }),
      connect('A', 'away'),
      act({ t: 'resolve', d: 'A', op: 'createTask', choice: 'keep' }),
      eq('A.allClosed', true),
      connect('A', 'home'),
      settle,
      see({ server: { writer: { at: 'cloud' }, commands: ['create'] }, A: { copy: { linked: true } } }),
    ),
  );

  add(
    '5: a message taken back after its record closed has all its attachments',
    NONE,
    idle,
    followUp('A', '$m', true),
    x('A'),
    x('A'),
    see({ A: { openList: [], attachmentCopies: ['$m'] } }),
    branch(
      act({ t: 'moveOriginal', d: 'A', messageId: '$m' }),
      ev('takeSlot'),
      ev('prepFail'),
      look('A'),
      see({ A: { attachmentCopies: ['$m'] } }),
      act({ t: 'returnInput', d: 'A', messageId: '$m' }),
      x('A'),
      eq('A.returned', [{ messageId: '$m', attachments: true, attachmentsComplete: true }]),
      settle,
    ),
    runToEnd,
    look('A'),
    eq('A.attachmentCopies', []),
  );

  add(
    '6: a handoff with a folder uploads first, packs in one write, and uploads again when the upload is gone',
    local('M1'),
    act({ t: 'toCloud', d: 'A', folder: true }),
    x('A'),
    see({ A: { open: { toCloud: { state: 'prepared', uploaded: true, pkg: null } }, copy: { writable: true } } }),
    branch(act({ t: 'cancelToCloud', d: 'A' }), see({ A: { held: [{ messageId: 'M1' }], copy: { writable: true } } }), settle, eq('server.uploads', [])),
    advance(WEEK),
    ask('A'),
    eq('answer', { type: 'error', code: 'uploadGone' }),
    reply(0),
    see({ A: { open: { toCloud: { state: 'packed', uploaded: false, pkg: { rows: ['M1'] } } }, copy: { writable: false } } }),
    eq('A.held', []),
    save('packed'),
    // The new upload starts once the server has answered the release of the one that is gone.
    unavailable({ t: 'drive', d: 'A' }),
    upload('A'),
    x('A'),
    x('A'),
    okIs({ result: 'accepted' }),
    compare('packed', 'A.first.toCloud.pkg.digest', 'same', 'A.open.toCloud.pkg.digest'),
    see({ server: { inputs: { M1: { state: 'queued' } } } }),
  );

  add(
    '7: a snapshot is taken from committed files only',
    NONE,
    cloudTaskRunning,
    ev('writeBegin'),
    branch(
      sync('B', 'list'),
      sync('B', 'read'),
      see({ B: { copy: null, reading: null } }),
      ev('writeFile'),
      ev('writeCommit'),
      sync('B', 'read'),
      eq('B.copy.ledger', ['$M']),
      settle,
    ),
    // A restart decides a registered write by the file on disk.
    branch(ev('writeFile'), save('written'), ev('restart'), see({ server: { writing: null, ledger: ['$M'] } }), compare('written', 'server.contentRevision', 'greater'), settle),
    branch(save('before'), ev('restart'), see({ server: { writing: null, ledger: [] } }), compare('before', 'server.contentRevision', 'same'), settle),
    branch(act({ t: 'moveBack', d: 'A' }), x('A'), unavailable({ t: 'event', event: { type: 'moveReady' } }), ev('writeFile'), ev('writeCommit'), ev('moveReady'), eq('server.move.ledger', ['$M'])),
  );

  add(
    '8: a deletion learnt while a snapshot is read ends the read',
    NONE,
    largeWaiting,
    sync('B', 'list'),
    sync('B', 'read'),
    act({ t: 'deleteConversation', d: 'A' }),
    x('A'),
    eq('server.snapshotsKept', ['B']),
    branch(sync('B', 'list'), see({ B: { copy: null, reading: null, knownDeleted: true } }), unavailable({ t: 'read', d: 'B' }), settle),
    branch(sync('B', 'read'), see({ B: { copy: null, reading: null, knownDeleted: true } }), settle),
  );

  add(
    '9: a run that fails before it gets a slot leaves its input returnable',
    local('M1', 'M2'),
    twoQueued,
    ev('prepFail'),
    see({ server: { inputs: { M1: { state: 'unstarted', hasBody: true } }, run: { messageId: 'M2', phase: 'queued' } } }),
  );

  add(
    '9: a pause ends what the goal queued',
    NONE,
    idle,
    raw('B', { kind: 'goalSet', requestId: 'g1', messageId: 'G' }),
    runToEnd,
    ev('goalNext'),
    bind('$goal', 'server.lastInput'),
    ev('takeSlot'),
    see({ server: { inputs: { $goal: { state: 'preparing' } } } }),
    raw('B', { kind: 'pause', requestId: 'p1' }),
    see({ server: { inputs: { $goal: { state: 'withdrawn' } }, run: null } }),
  );

  add(
    '10: a goal set on a restored conversation is not cleared by the computer that had moved it back',
    NONE,
    idle,
    ev('backup'),
    moveBack('A'),
    ev('restore'),
    connect('A', 'home'),
    connect('B', 'home'),
    raw('B', { kind: 'goalSet', requestId: 'g1', messageId: 'G' }),
    eq('server.writer', { at: 'cloud', fromBackup: false }),
    raw('A', { kind: 'reclaim', requestId: 'q1' }),
    okIs({ result: 'refused', reason: 'inCloud' }),
    sync('A', 'list'),
    act({ t: 'resolveCopy', d: 'A', choice: 'keepLocal' }),
    see({ A: { copy: { linked: false, detached: true, writable: true } }, server: { goal: 'set' } }),
    // The goal keeps its turn in the cloud and is met there.
    settle,
    see({ server: { goal: 'met', goalTurns: 1, writer: { at: 'cloud' }, inputs: { G: { state: 'done' } } } }),
  );

  add(
    '11: the start data of an input stays until its run has ended for good',
    NONE,
    cloudTaskRunning,
    write,
    look('B'),
    see({ server: { inputs: { $M: { hasBody: true } } } }),
    ev('restart'),
    ev('takeSlot'),
    ev('grant'),
    see({ server: { inputs: { $M: { hasBody: true } } } }),
    ev('runEnd'),
    look('B'),
    see({ server: { inputs: { $M: { hasBody: false } } } }),
  );

  add(
    '12: messages waiting when a stop pauses the cloud conversation stay in the server queue and run once continued',
    local('M1', 'M2'),
    twoQueued,
    look('A'),
    act({ t: 'stop', d: 'A' }),
    x('A'),
    eq('A.held', []),
    see({ A: { copy: { writable: false } }, server: { paused: true, inputs: { M1: { state: 'queued', hasBody: true }, M2: { state: 'queued', hasBody: true } } } }),
    branch(
      raw('A', { kind: 'continue', requestId: 'c1' }),
      settle,
      see({ starts: { M1: 1, M2: 1 }, server: { ledger: ['M1', 'M2'] } }),
    ),
    branch(
      look('B'),
      act({ t: 'deleteConversation', d: 'B' }),
      x('B'),
      settle,
      see({ A: { copy: null, held: [] }, server: { writer: { at: 'deleted' }, inputs: { M1: { state: 'withdrawn', freshStarts: 0 }, M2: { state: 'withdrawn', freshStarts: 0 } } } }),
    ),
  );

  add(
    '13: cancelling a move request that was refused returns that refusal',
    NONE,
    idle,
    look('B'),
    act({ t: 'moveBack', d: 'A' }),
    act({ t: 'moveBack', d: 'B' }),
    x('A'),
    lost('B'),
    act({ t: 'cancelMove', d: 'B' }),
    x('B'),
    see({ answer: { type: 'ok', outcome: { move: 'refused', reason: 'moving' }, now: { writer: 'cloud' } }, B: { allClosed: true }, server: { move: { device: 'A' } } }),
  );

  add(
    '14: after the application closed during a local run, the other waiting messages do not start by themselves',
    local('M1', 'M2'),
    twoQueued,
    moveBack('A'),
    act({ t: 'dispatchHeld', d: 'A' }),
    act({ t: 'quit', d: 'A' }),
    see({ A: { held: [{ messageId: 'M1', state: 'held', auto: false }, { messageId: 'M2', state: 'held', auto: false }] } }),
    settle,
    eq('A.execs', {}),
    see({ A: { held: [{}, {}] } }),
  );

  add(
    '15: attachments published for a send the server refused are removed when the message is taken back',
    NONE,
    idle,
    look('B'),
    followUp('A', '$m', true),
    x('A'),
    moveBack('B'),
    x('A'),
    okIs({ result: 'refused', reason: 'notInCloud' }),
    eq('server.uploads', [{ conversation: 'this', messageId: '$m', used: false }]),
    act({ t: 'returnOp', d: 'A' }),
    x('A'),
    eq('server.uploads', []),
    eq('server.otherFiles', ['other0']),
    see({ A: { returned: [{ messageId: '$m' }] } }),
  );

  add(
    '15: attachments published for a send refused because the conversation was deleted are gone, and the message comes back',
    NONE,
    idle,
    look('B'),
    followUp('A', '$m', true),
    x('A'),
    act({ t: 'deleteConversation', d: 'B' }),
    x('B'),
    // The delete removed the files the conversation's messages had published; those of the other conversation stay.
    eq('server.uploads', []),
    eq('server.otherFiles', ['other0']),
    x('A'),
    okIs({ result: 'refused', reason: 'deleted' }),
    act({ t: 'returnOp', d: 'A' }),
    x('A'),
    okIs({ revoke: 'neverReceived', conversation: 'removed' }),
    eq('server.otherFiles', ['other0']),
    eq('A.returned', [{ messageId: '$m', attachments: true, attachmentsComplete: true }]),
  );

  add(
    '16: a confirmed delete first ends the message that still waits to be sent',
    NONE,
    cloudTaskRunning,
    followUp('A', '$m'),
    ask('A'),
    reply(0),
    act({ t: 'deleteConversation', d: 'A' }),
    eq('A.openList', [
      { kind: 'followUp', then: null },
      { kind: 'revoke', then: 'return' },
      { kind: 'deleteConversation', then: null },
    ]),
    ev('runEnd'),
    x('A'),
    okIs({ revoke: 'neverReceived' }),
    // The message is back with the user until the delete is done.
    see({ A: { returned: [{ messageId: '$m' }] } }),
    x('A'),
    okIs({ deletion: 'deleted' }),
    eq('A.returned', []),
    settle,
    see({ server: { inputs: { $m: { state: 'withdrawn', freshStarts: 0 } } } }),
    eq('A.copy', null),
  );

  add(
    '16: a stop returns the message that waits to be sent, and stops only the run the user saw',
    NONE,
    cloudTaskRunning,
    look('A'),
    branch(
      followUp('A', '$m'),
      ask('A'),
      reply(0),
      act({ t: 'stop', d: 'A' }),
      see({ A: { open: { stopTask: { seen: '$M' } } } }),
      x('A'),
      see({ A: { returned: [{ messageId: '$m' }] } }),
      x('A'),
      okIs({ stopped: true }),
      see({ server: { inputs: { $M: { state: 'done' } } } }),
      settle,
    ),
    branch(
      ev('runEnd'),
      look('B'),
      followUp('B', '$n'),
      x('B'),
      ev('takeSlot'),
      ev('grant'),
      act({ t: 'stop', d: 'A' }),
      x('A'),
      okIs({ stopped: false }),
      see({ server: { run: { messageId: '$n', phase: 'running' } } }),
      settle,
    ),
  );
});

group('counterexamples of the sixth review (R6) and of the phase A search (PA)', () => {
  add(
    'R6-1: a late acknowledgement of an earlier handover leaves the content of a later one on the server',
    local('M1', 'M2'),
    twoQueued,
    look('A'),
    ...downloadPackage('A'),
    x('A'),
    x('A'),
    act({ t: 'toCloud', d: 'A', folder: false }),
    x('A'),
    look('A'),
    // A moves the conversation back once more; the server hands the inputs over under a new handover id and the answer stays on its way.
    ...downloadPackage('A'),
    drive('A'),
    serve(0),
    // The acknowledgement of the first handover reaches the server late.
    act({ t: 'replay', n: 4 }),
    bind('$second', 'server.inputs.M1.handoff'),
    eq('answer', { type: 'ack', accepted: false }),
    see({
      server: {
        inputs: {
          M1: { state: 'handed', holder: 'A', handoff: '$second', received: false, hasBody: true },
          M2: { state: 'handed', holder: 'A', handoff: '$second', received: false, hasBody: true },
        },
      },
    }),
    act({ t: 'loseReply', n: 0 }),
    x('A'),
    see({ A: { held: [{ messageId: 'M1', handoff: '$second' }, { messageId: 'M2', handoff: '$second' }] } }),
    x('A'),
    see({ server: { inputs: { M1: { received: true, hasBody: false }, M2: { received: true, hasBody: false } } } }),
    settle,
  );

  add(
    'R6-2: a message waiting to be sent stays with the user when the delete is refused or the user keeps the conversation',
    NONE,
    cloudTaskRunning,
    look('B'),
    followUp('A', '$m'),
    act({ t: 'deleteConversation', d: 'A' }),
    branch(
      connect('A', 'away'),
      act({ t: 'resolve', d: 'A', op: 'deleteConversation', choice: 'keep' }),
      act({ t: 'resolve', d: 'A', op: 'followUp', choice: 'return' }),
      connect('A', 'home'),
      act({ t: 'sendReturned', d: 'A' }),
      bind('$m2', 'A.lastMessage'),
      settle,
      see({ starts: { $M: 1, $m2: 1 }, server: { ledger: ['$M', '$m2'] } }),
    ),
    drive('A'),
    // The message never reached the server: it is back with the user until the delete is done.
    see({ A: { returned: [{ messageId: '$m' }], openList: [{ kind: 'deleteConversation', then: null }] } }),
    ev('runEnd'),
    moveBack('B'),
    x('A'),
    okIs({ deletion: 'refused' }),
    see({ A: { returned: [{ messageId: '$m' }], copy: { linked: true, writable: false } } }),
    settle,
    see({ A: { returned: [{ messageId: '$m' }] } }),
  );

  add(
    'R6-3: a message deleted with the conversation, or taken back once, cannot be taken back again',
    local('M1', 'M2'),
    twoQueued,
    look('A'),
    branch(act({ t: 'returnInput', d: 'A', messageId: 'M2' }), unavailable({ t: 'returnInput', d: 'A', messageId: 'M2' })),
    act({ t: 'deleteConversation', d: 'A' }),
    unavailable({ t: 'returnInput', d: 'A', messageId: 'M2' }),
    x('A'),
    okIs({ deletion: 'deleted' }),
    see({ A: { copy: null, returned: [], held: [] } }),
  );

  add(
    'R6-4: a move back carries the input whose preparation failed',
    local('M1', 'M2'),
    twoQueued,
    act({ t: 'moveBack', d: 'A' }),
    drive('A'),
    ev('prepFail'),
    serve(0),
    ev('moveReady'),
    eq('server.move.manifest', given('M1', 'M2')),
    see({ server: { inputs: { M1: { state: 'offered' }, M2: { state: 'offered' } } } }),
    settle,
    see({ server: { writer: { at: 'device', device: 'A', valid: true } }, starts: { M1: 1, M2: 1 } }),
  );

  add(
    'R6-5: a late stop does not end a run that another computer started after the one the user saw',
    NONE,
    cloudTaskRunning,
    write,
    branch(
      ev('runEnd'),
      look('A'),
      eq('A.copy.run', null),
      look('B'),
      followUp('B', '$n'),
      x('B'),
      ev('takeSlot'),
      ev('grant'),
      act({ t: 'stop', d: 'A' }),
      x('A'),
      okIs({ stopped: false }),
      see({ server: { run: { messageId: '$n', phase: 'running' } }, A: { first: { stopTask: { seen: null } } } }),
      settle,
      see({ starts: { $M: 1, $n: 1 } }),
    ),
    look('A'),
    act({ t: 'stop', d: 'A' }),
    drive('A'),
    ev('runEnd'),
    look('B'),
    followUp('B', '$n'),
    x('B'),
    ev('takeSlot'),
    ev('grant'),
    serve(0),
    okIs({ stopped: false }),
    see({ server: { run: { messageId: '$n', phase: 'running' } }, A: { first: { stopTask: { seen: '$M' } } } }),
    settle,
    see({ starts: { $M: 1, $n: 1 } }),
  );

  add(
    'R6-6: a computer that takes a message from the cloud takes its attachments before it acknowledges the message',
    NONE,
    idle,
    followUp('A', '$m', true),
    x('A'),
    x('A'),
    look('B'),
    ...downloadPackage('B'),
    x('B'),
    unavailable({ t: 'heldToReturned', d: 'B' }),
    unavailable({ t: 'dispatchHeld', d: 'B' }),
    see({ B: { held: [{ messageId: '$m', attachments: true, files: false }] }, network: { requests: [] } }),
    x('B'),
    see({ answer: { type: 'file', found: true }, B: { held: [{ messageId: '$m', files: true }] }, server: { inputs: { $m: { received: false } } } }),
    x('B'),
    see({ answer: { type: 'ack', accepted: true }, server: { inputs: { $m: { received: true } } } }),
    act({ t: 'heldToReturned', d: 'B' }),
    eq('B.returned', [{ messageId: '$m', attachments: true, attachmentsComplete: true }]),
  );

  add(
    'R6-7: a copy of the data line before a restore cannot delete the conversation on the new one',
    NONE,
    cloudTaskRunning,
    look('A'),
    ev('backup'),
    ev('restore'),
    connect('A', 'home'),
    unavailable({ t: 'deleteConversation', d: 'A' }),
    raw('B', { kind: 'continue', requestId: 'c1' }),
    ev('takeSlot'),
    ev('grant'),
    ...write,
    ev('runEnd'),
    raw('B', { kind: 'goalSet', requestId: 'g1', messageId: 'G' }),
    unavailable({ t: 'deleteConversation', d: 'A' }),
    settle,
    // The goal B set on the new data line stays, and A shows it once it has read the conversation again.
    see({ server: { goal: 'met', inputs: { G: { state: 'done' } } }, A: { copy: { linked: true } } }),
  );

  add(
    'R6-7: messages held from before a restore stay on the computer when the restored conversation moved on in the cloud',
    NONE,
    idle,
    ev('backup'),
    followUp('A', '$m'),
    x('A'),
    look('A'),
    ...moveBack('A'),
    see({ A: { held: [{ messageId: '$m', state: 'held' }], copy: { writable: true } } }),
    ev('restore'),
    connect('A', 'home'),
    raw('B', { kind: 'goalSet', requestId: 'g1', messageId: 'G' }),
    unavailable({ t: 'toCloud', d: 'A', folder: false }),
    // A's writable copy and held message freeze across the restore until the user decides to keep them local and run.
    sync('A', 'list'),
    act({ t: 'resolveCopy', d: 'A', choice: 'keepLocal' }),
    see({ A: { held: [{ messageId: '$m', state: 'held', frozen: true }], copy: { linked: false, detached: true, writable: true } } }),
    act({ t: 'dispatchHeld', d: 'A' }),
    settle,
    eq('A.execs.$m', 1),
  );

  add(
    'R6-8: a record of a computer that was removed waits for its user, who can run the message here after pairing again',
    NONE,
    act({ t: 'create', d: 'A' }),
    bind('$M', 'A.lastMessage'),
    removeDevice('A'),
    settle,
    see({ A: { open: { createTask: {} }, messages: [{ messageId: '$M', mark: 'sending' }] } }),
    pair('A'),
    act({ t: 'resolve', d: 'A', op: 'createTask', choice: 'runHere' }),
    settle,
    see({ starts: { $M: 1 }, A: { allClosed: true, messages: [{ messageId: '$M', mark: 'local' }] } }),
  );

  add(
    'R6-11: a list answered while a create record is open changes nothing, and the next list removes the deleted conversation',
    NONE,
    act({ t: 'create', d: 'A' }),
    bind('$M', 'A.lastMessage'),
    ask('A'),
    look('B'),
    act({ t: 'deleteConversation', d: 'B' }),
    x('B'),
    sync('A', 'list'),
    // The create answer was made before the delete: it links the copy, and the list seen meanwhile changed nothing.
    reply(0),
    see({ A: { listed: { exists: false }, knownDeleted: false, openList: [], copy: { linked: true, writable: false } } }),
    settle,
    see({ A: { copy: null, knownDeleted: true }, server: { writer: { at: 'deleted' } } }),
  );

  add(
    'R6-12: a goal turn whose preparation failed is followed by another turn',
    NONE,
    idle,
    raw('B', { kind: 'goalSet', requestId: 'g1', messageId: 'G' }),
    runToEnd,
    branch(
      ev('goalNext'),
      bind('$goal', 'server.lastInput'),
      ev('takeSlot'),
      ev('prepFail'),
      settle,
      see({ server: { goal: 'met', goalTurns: 1, inputs: { $goal: { state: 'withdrawn', freshStarts: 0 } } } }),
    ),
    branch(
      ev('goalNext'),
      ev('takeSlot'),
      raw('B', { kind: 'pause', requestId: 'p1' }),
      raw('B', { kind: 'continue', requestId: 'c1' }),
      // The turn the pause ended is not run; the goal queues its next turn.
      ev('goalNext'),
      see({ server: { goal: 'set', paused: false, run: { phase: 'queued' } } }),
      settle,
      see({ server: { goal: 'met', goalTurns: 1 } }),
    ),
  );

  add(
    'PA-1: a restart keeps a message the worker registered and never wrote out of the message file',
    NONE,
    cloudTaskRunning,
    ev('writeBegin'),
    ev('restart'),
    see({ server: { writing: null, ledger: [] } }),
    settle,
    see({ server: { ledger: ['$M'] } }),
  );

  add(
    'UX-1: the first message of a cloud task shows from the moment it is sent, and the running conversation stays in the sidebar',
    NONE,
    act({ t: 'create', d: 'A' }),
    bind('$M', 'A.lastMessage'),
    eq('A.shown', [{ messageId: '$M', label: 'sending' }]),
    eq('A.inSidebar', true),
    x('A'),
    // The copy is linked to the cloud conversation, which this computer has not read yet.
    see({ A: { copy: { linked: true, version: null, ledger: [] } } }),
    eq('A.shown', [{ messageId: '$M', label: 'message' }]),
    eq('A.inSidebar', true),
    ev('takeSlot'),
    ev('grant'),
    eq('A.shown', [{ messageId: '$M', label: 'message' }]),
    eq('A.inSidebar', true),
    // The snapshot holds the message as the input of the run, before the worker has written it.
    look('A'),
    see({ A: { copy: { ledger: [], run: '$M' } } }),
    eq('A.shown', [{ messageId: '$M', label: 'message' }]),
    ...write,
    look('A'),
    look('B'),
    eq('A.shown', [{ messageId: '$M', label: 'message' }]),
    eq('B.shown', [{ messageId: '$M', label: 'message' }]),
    eq('B.inSidebar', true),
  );

  add(
    'UX-2: a follow-up message shows as sending at once and stays shown until a later read of the conversation holds it',
    NONE,
    idle,
    look('A'),
    followUp('A', '$m'),
    eq('A.shown', [{ messageId: '$M', label: 'message' }, { messageId: '$m', label: 'sending' }]),
    x('A'),
    eq('A.shown', [{ messageId: '$M', label: 'message' }, { messageId: '$m', label: 'message' }]),
    ev('takeSlot'),
    ev('grant'),
    eq('A.shown', [{ messageId: '$M', label: 'message' }, { messageId: '$m', label: 'message' }]),
    look('A'),
    see({ A: { copy: { ledger: ['$M'], run: '$m' } } }),
    eq('A.shown', [{ messageId: '$M', label: 'message' }, { messageId: '$m', label: 'message' }]),
  );

  add(
    'PA-2: a command answered while a write is registered reports the content version that write leaves',
    NONE,
    cloudTaskRunning,
    ev('writeBegin'),
    raw('A', { kind: 'pause', requestId: 'p1' }),
    save('paused'),
    compare('paused', 'answer.now.contentRevision', 'same', 'server.contentRevision'),
    compare('paused', 'answer.now.seq', 'same', 'server.seq'),
  );
});

group('the first round of the eighth review (R8)', () => {
  add(
    'R8-1: a message taken back before the computer paired again does not run in the cloud after an older backup is restored',
    NONE,
    createdLost,
    ev('backup'),
    act({ t: 'runHere', d: 'A' }),
    x('A'),
    okIs({ revoke: 'withdrawn' }),
    act({ t: 'localStart', d: 'A' }),
    act({ t: 'localFinish', d: 'A' }),
    removeDevice('A'),
    pair('A'),
    ev('restore'),
    settle,
    // Runs are counted per data line: on the restored line the message never starts.
    see({ server: { inputs: { $M: { state: 'withdrawn', launches: [] } } } }),
    eq('starts.$M', 0),
  );

  add(
    "R8-2: a conversation that was never in the cloud stays this computer's own when its handover is refused",
    local('M1'),
    act({ t: 'dispatchHeld', d: 'A' }),
    act({ t: 'localStart', d: 'A' }),
    act({ t: 'localFinish', d: 'A' }),
    act({ t: 'mirror', d: 'A' }),
    serve(0),
    act({ t: 'quit', d: 'A' }),
    removeDevice('A'),
    pair('A'),
    act({ t: 'toCloud', d: 'A', folder: false }),
    x('A'),
    okIs({ result: 'refused', reason: 'place' }),
    see({ A: { copy: { linked: false, writable: true, ledger: ['M1'] } } }),
    settle,
    see({ A: { copy: { ledger: ['M1'] } } }),
  );

  add(
    'R8-3: a message whose attachments can no longer be fetched after pairing again goes back to the user',
    NONE,
    idle,
    followUp('A', '$m', true),
    x('A'),
    x('A'),
    look('B'),
    act({ t: 'moveBack', d: 'B' }),
    x('B'),
    ev('moveReady'),
    x('B'),
    x('B'),
    eq('B.held.0.files', false),
    removeDevice('B'),
    pair('B'),
    act({ t: 'resolve', d: 'B', op: 'toDevice', choice: 'abandon' }),
    // The handover of the earlier pairing no longer gives its attachments: the user takes the message back as text.
    unavailable({ t: 'dispatchHeld', d: 'B' }),
    act({ t: 'heldToReturned', d: 'B' }),
    eq('B.returned', [{ messageId: '$m', attachments: true, attachmentsComplete: false }]),
    settle,
    eq('B.returned', [{ messageId: '$m', attachments: true, attachmentsComplete: false }]),
    eq('B.held', []),
  );

  add(
    'R8-4: a goal waits for the user after a stop, and after the message that set it is withdrawn or fails to start',
    NONE,
    cloudTaskRunning,
    branch(
      raw('A', { kind: 'goalSet', requestId: 'g1', messageId: 'G' }),
      look('A'),
      act({ t: 'stop', d: 'A' }),
      x('A'),
      settle,
      see({ server: { goal: 'set', paused: true, lastInput: 'G' } }),
    ),
    branch(
      raw('A', { kind: 'goalSet', requestId: 'g1', messageId: 'G' }),
      look('A'),
      act({ t: 'returnInput', d: 'A', messageId: 'G' }),
      x('A'),
      settle,
      see({ server: { goal: 'set', paused: true, lastInput: 'G' } }),
    ),
    branch(
      ...write,
      ev('runEnd'),
      raw('A', { kind: 'goalSet', requestId: 'g1', messageId: 'G' }),
      ev('takeSlot'),
      ev('prepFail'),
      settle,
      see({ server: { goal: 'set', paused: true, lastInput: 'G', inputs: { G: { state: 'unstarted' } } } }),
    ),
  );

  add(
    'R8-5: a message the cloud did not run while it ran a later one waits for the user on the computer it moves back to',
    local('M1', 'M2'),
    twoQueued,
    ev('prepFail'),
    ...runToEnd,
    see({ server: { ledger: ['M2'], inputs: { M1: { state: 'unstarted' } } } }),
    ...moveBack('A'),
    eq('A.held.0.messageId', 'M1'),
    eq('A.held.0.auto', false),
    settle,
    eq('starts.M1', 0),
  );

  add(
    'R8-6: a message the cloud did not run can be taken back with its attachments after a restore is undone',
    NONE,
    idle,
    ev('backup'),
    followUp('A', '$m', true),
    x('A'),
    x('A'),
    ev('takeSlot'),
    ev('prepFail'),
    act({ t: 'moveOriginal', d: 'A', messageId: '$m' }),
    look('A'),
    ev('restore'),
    connect('A', 'home'),
    look('A'),
    ev('undoRestore'),
    connect('A', 'home'),
    settle,
    act({ t: 'returnInput', d: 'A', messageId: '$m' }),
    x('A'),
    eq('A.returned', [{ messageId: '$m', attachments: true, attachmentsComplete: true }]),
  );

  add(
    'R8-7: a revoke sent before the data line changed is sent again unless the user keeps the conversation, and what it reads is shown as it is',
    NONE,
    createdLost,
    branch(
      raw('B', { kind: 'pause', requestId: 'p1' }),
      act({ t: 'deleteConversation', d: 'A' }),
      drive('A'),
      act({ t: 'loseRequest', n: 0 }),
      connect('A', 'away'),
      act({ t: 'resolve', d: 'A', op: 'createTask', choice: 'abandon' }),
      see({ A: { open: { revoke: { then: 'none' } } } }),
      connect('A', 'home'),
      x('A'),
      see({ server: { inputs: { $M: { state: 'withdrawn' } } } }),
      raw('B', { kind: 'continue', requestId: 'c1' }),
      settle,
      eq('starts.$M', 0),
    ),
    branch(
      look('B'),
      act({ t: 'deleteConversation', d: 'B' }),
      x('B'),
      connect('A', 'away'),
      act({ t: 'resolve', d: 'A', op: 'createTask', choice: 'keep' }),
      connect('A', 'home'),
      settle,
      eq('A.messages.0.mark', 'notRun'),
      see({ A: { copy: { linked: false, writable: true } } }),
    ),
  );

  add(
    'R8-8: the attachments of a message handed to a computer stay on the server until that computer has them, also when the conversation is deleted',
    NONE,
    idle,
    followUp('A', '$m', true),
    x('A'),
    x('A'),
    look('A'),
    ...downloadPackage('A'),
    x('A'),
    eq('A.held.0.files', false),
    raw('A', { kind: 'delete', requestId: 'd1' }),
    see({ server: { writer: { at: 'deleted' } } }),
    eq('server.uploads', [{ conversation: 'this', messageId: '$m', used: true }]),
    x('A'),
    eq('A.held.0.files', true),
    x('A'),
    eq('server.uploads', []),
    settle,
    eq('A.execs.$m', 1),
  );

  add(
    'R8-9: while the connection is down, position changes, stops and deletes are unavailable while follow-ups queue locally',
    NONE,
    idle,
    look('A'),
    connect('A', 'off'),
    unavailable({ t: 'stop', d: 'A' }),
    unavailable({ t: 'moveBack', d: 'A' }),
    unavailable({ t: 'deleteConversation', d: 'A' }),
    ...followUp('A', '$m'),
    eq('A.shown', [
      { messageId: '$M', label: 'message' },
      { messageId: '$m', label: 'sending' },
    ]),
    connect('A', 'home'),
    settle,
    eq('starts.$m', 1),
  );

  add(
    'R8-10: a revoke or a repeated delete is a command whose result can be read again',
    NONE,
    idle,
    raw('B', { kind: 'delete', requestId: 'd1' }),
    raw('B', { kind: 'delete', requestId: 'd2' }),
    okIs({ deletion: 'alreadyDeleted' }),
    raw('B', { kind: 'result', requestId: 'd2', messageId: null }),
    see({ answer: { type: 'result', known: true, outcome: { deletion: 'alreadyDeleted' } } }),
    raw('B', { kind: 'revokeHandoff', requestId: 'h1', targetRequestId: 'never' }),
    raw('B', { kind: 'result', requestId: 'h1', messageId: null }),
    see({ answer: { type: 'result', known: true, outcome: { target: 'neverReceived' } } }),
  );

  add(
    'R8-11: a restored backup whose conversation is on a computer removed since gives the conversation back to the cloud',
    NONE,
    idle,
    ...moveBack('A'),
    see({ server: { writer: { at: 'device', device: 'A' } } }),
    ev('backup'),
    removeDevice('A'),
    ev('restore'),
    see({ server: { writer: { at: 'cloud', fromBackup: true } } }),
  );

  add(
    'R8-12: held messages run in the order they were sent, also when an earlier one still fetches its files',
    NONE,
    idle,
    followUp('A', '$m', true),
    x('A'),
    x('A'),
    raw('A', { kind: 'goalSet', requestId: 'g1', messageId: 'G' }),
    look('B'),
    act({ t: 'moveBack', d: 'B' }),
    x('B'),
    ev('moveReady'),
    x('B'),
    x('B'),
    see({ B: { held: [{ messageId: '$m', files: false }, { messageId: 'G', files: true }] } }),
    unavailable({ t: 'dispatchHeld', d: 'B' }),
    settle,
    eq('B.copy.ledger', ['$M', '$m', 'G']),
  );

  add(
    'R8-13: a kept new task whose message ended unstarted in the cloud shows as not run as soon as its result is read',
    NONE,
    ...createdLost,
    ev('takeSlot'),
    ev('prepFail'),
    see({ server: { inputs: { $M: { state: 'unstarted' } } } }),
    connect('A', 'away'),
    act({ t: 'resolve', d: 'A', op: 'createTask', choice: 'keep' }),
    connect('A', 'home'),
    // Back on the line a read-only result check updates the message without opening a revoke record.
    sync('A', 'read'),
    eq('A.messages', [{ messageId: '$M', mark: 'notRun' }]),
    // It stays an input of the cloud conversation, which a move back may hand over: it is taken back, never run here.
    unavailable({ t: 'runHere', d: 'A' }),
    settle,
  );

  add(
    'R8-14: inputs a move back handed over are fetched and confirmed when the computer is back on their line, after the user stopped waiting and the conversation was deleted',
    NONE,
    idle,
    followUp('A', '$m', true),
    x('A'),
    x('A'),
    look('A'),
    ...downloadPackage('A'),
    x('A'),
    eq('A.held.0.files', false),
    connect('A', 'away'),
    act({ t: 'resolve', d: 'A', op: 'toDevice', choice: 'abandon' }),
    // No snapshot gives the input again once the conversation is deleted: the held row fetches its files and confirms receipt, staying frozen until dispatched.
    raw('A', { kind: 'delete', requestId: 'd1' }),
    connect('A', 'home'),
    sync('A', 'read'),
    eq('A.held.0.files', true),
    sync('A', 'read'),
    eq('server.uploads', []),
    settle,
    eq('A.execs', {}),
    act({ t: 'resolveCopy', d: 'A', choice: 'keepLocal' }),
    act({ t: 'dispatchHeld', d: 'A' }),
    settle,
    eq('A.execs.$m', 1),
  );

  add(
    'R8-15: a delete the user confirmed freezes when the computer lost its pairing and deletes locally once the user chooses localOnly',
    NONE,
    ...createdLost,
    look('B'),
    ...moveBack('B'),
    ask('A'),
    act({ t: 'replyQuit', n: 0 }),
    removeDevice('A'),
    act({ t: 'deleteConversation', d: 'A' }),
    x('A'),
    act({ t: 'resolve', d: 'A', op: 'createTask', choice: 'localOnly' }),
    settle,
    see({ A: { copy: null, messages: [], allClosed: true } }),
  );

  add(
    'R8-16: a new task the cloud ran, whose saved conclusion belongs to an earlier pairing, shows its cloud conversation after pairing again',
    NONE,
    ...createdLost,
    look('B'),
    ...moveBack('B'),
    ask('A'),
    act({ t: 'replyQuit', n: 0 }),
    removeDevice('A'),
    act({ t: 'toCloud', d: 'B', folder: true }),
    pair('A'),
    act({ t: 'resolve', d: 'A', op: 'createTask', choice: 'keep' }),
    settle,
    see({ A: { copy: { linked: true }, shown: [{ messageId: '$M', label: 'message' }], inSidebar: true } }),
  );
});

group('what the eighth review added to the model (R8M)', () => {
  add(
    'R8M-1: a new task with attachments uploads them first and is sent again with new files when the user changes them',
    NONE,
    act({ t: 'create', d: 'A', attach: true }),
    bind('$M', 'A.lastMessage'),
    x('A'),
    see({ server: { uploads: [{ messageId: '$M', used: false }] } }),
    // The files changed before the task left: its upload is released and the task is sent again.
    act({ t: 'replaceTask', d: 'A' }),
    x('A'),
    okIs({ revoke: 'neverReceived' }),
    // The revoke leaves the old id withdrawn, so the task can never be created under it.
    see({ server: { inputs: { $M: { state: 'withdrawn' } }, uploads: [] } }),
    bind('$N', 'A.lastMessage'),
    // The replacement is a new task under new ids; the old message and its upload are gone from the computer.
    eq('A.messages', [{ messageId: '$N', mark: 'sending' }]),
    eq('A.attachmentCopies', ['$N']),
    x('A'),
    eq('server.uploads', [{ conversation: 'this', messageId: '$N', used: false }]),
    // The model holds one conversation id, so the new task's own conversation is not modeled past this point.
    settle,
    eq('starts.$M', 0),
  );

  add(
    'R8M-2: an answer whose conclusion was saved as the application closed is read again and applied after the restart',
    NONE,
    act({ t: 'create', d: 'A' }),
    bind('$M', 'A.lastMessage'),
    ask('A'),
    act({ t: 'replyQuit', n: 0 }),
    see({ A: { open: { createTask: {} } } }),
    settle,
    see({ A: { copy: { linked: true } }, starts: { $M: 1 } }),
    eq('A.messages.0.mark', 'cloud'),
  );
});

group('what the second UX review decided (UX2)', () => {
  add(
    'UX2-1: while disconnected, creating a cloud task and sending or taking back an unsent follow-up work locally and send once on reconnect',
    NONE,
    branch(
      connect('A', 'off'),
      act({ t: 'create', d: 'A' }),
      bind('$M', 'A.lastMessage'),
      eq('A.shown', [{ messageId: '$M', label: 'sending' }]),
      eq('A.inSidebar', true),
      unavailable({ t: 'drive', d: 'A' }),
      connect('A', 'home'),
      settle,
      eq('starts.$M', 1),
      eq('A.shown', [{ messageId: '$M', label: 'message' }]),
    ),
    branch(
      ...idle,
      look('A'),
      connect('A', 'off'),
      unavailable({ t: 'moveBack', d: 'A' }),
      unavailable({ t: 'deleteConversation', d: 'A' }),
      unavailable({ t: 'stop', d: 'A' }),
      ...followUp('A', '$m1'),
      ...followUp('A', '$m2'),
      eq('A.shown', [
        { messageId: '$M', label: 'message' },
        { messageId: '$m1', label: 'sending' },
        { messageId: '$m2', label: 'sending' },
      ]),
      act({ t: 'returnOp', d: 'A' }),
      eq('A.returned', [{ messageId: '$m1', attachments: false, attachmentsComplete: true }]),
      eq('A.shown', [
        { messageId: '$M', label: 'message' },
        { messageId: '$m2', label: 'sending' },
      ]),
      connect('A', 'home'),
      settle,
      eq('A.returned', [{ messageId: '$m1', attachments: false, attachmentsComplete: true }]),
      eq('starts.$m2', 1),
      ...moveBack('A'),
      connect('A', 'off'),
      unavailable({ t: 'toCloud', d: 'A', folder: false }),
    ),
  );

  add(
    'UX2-2: while the server stays offline for an unconfirmed task, running here starts on the computer and reconciles on reconnect',
    NONE,
    branch(
      ...createdLost,
      branch(
        connect('A', 'off'),
        act({ t: 'runHere', d: 'A' }),
        act({ t: 'localStart', d: 'A' }),
        act({ t: 'localFinish', d: 'A' }),
        eq('A.execs.$M', 1),
        connect('A', 'home'),
        drive('A'),
        x('A'),
        settle,
        eq('starts.$M', 1),
        see({
          server: { writer: { at: 'deleted' }, inputs: { $M: { state: 'withdrawn', freshStarts: 0 } } },
          A: { copy: { linked: false, writable: true, ledger: ['$M'] }, allClosed: true },
        }),
      ),
      branch(
        ev('takeSlot'),
        ev('grant'),
        connect('A', 'off'),
        act({ t: 'runHere', d: 'A' }),
        act({ t: 'localStart', d: 'A' }),
        act({ t: 'localFinish', d: 'A' }),
        eq('A.execs.$M', 1),
        connect('A', 'home'),
        settle,
        eq('starts.$M', 2),
        see({
          server: { writer: { at: 'cloud' }, inputs: { $M: { state: 'done', freshStarts: 1 } } },
          A: { copy: { linked: false, writable: true, ledger: ['$M'] }, allClosed: true },
        }),
      ),
      branch(
        connect('A', 'off'),
        act({ t: 'runHere', d: 'A' }),
        // Reconnecting after a restore before the local run starts freezes the consent until the user decides again.
        ev('backup'),
        ev('restore'),
        connect('A', 'home'),
        settle,
        eq('A.execs', {}),
        act({ t: 'resolve', d: 'A', op: 'createTask', choice: 'runHere' }),
        settle,
        eq('A.execs.$M', 1),
        see({ A: { messages: [{ messageId: '$M', mark: 'local' }] } }),
      ),
    ),
    branch(
      connect('A', 'off'),
      act({ t: 'create', d: 'A' }),
      bind('$M', 'A.lastMessage'),
      act({ t: 'runHere', d: 'A' }),
      act({ t: 'localStart', d: 'A' }),
      act({ t: 'localFinish', d: 'A' }),
      eq('A.execs.$M', 1),
      eq('A.allClosed', true),
      eq('server.writer.at', 'none'),
      connect('A', 'home'),
      settle,
      eq('starts.$M', 1),
      eq('server.inputs', {}),
      see({ server: { writer: { at: 'device', device: 'A' } } }),
    ),
  );

  add(
    'UX2-3: stopping a cloud task leaves waiting and preparing inputs paused in the server queue for any connected device',
    local('M1', 'M2'),
    ...twoQueued,
    ev('takeSlot'),
    look('A'),
    see({ server: { inputs: { M1: { state: 'preparing' }, M2: { state: 'queued' } } } }),
    act({ t: 'stop', d: 'A' }),
    x('A'),
    okIs({ stopped: true }),
    eq('A.held', []),
    unavailable({ t: 'event', event: { type: 'grant' } }),
    see({
      server: {
        paused: true,
        run: null,
        inputs: { M1: { state: 'queued', freshStarts: 0 }, M2: { state: 'queued', freshStarts: 0 } },
      },
    }),
    connect('A', 'off'),
    look('B'),
    branch(
      raw('B', { kind: 'continue', requestId: 'c1' }),
      connect('A', 'home'),
      settle,
      see({ starts: { M1: 1, M2: 1 }, server: { ledger: ['M1', 'M2'] } }),
    ),
    branch(
      ...followUp('B', '$m3'),
      x('B'),
      connect('A', 'home'),
      settle,
      eq('server.ledger', ['M1', 'M2', '$m3']),
    ),
    branch(
      ...moveBack('B'),
      see({
        B: { held: [{ messageId: 'M1', auto: false }, { messageId: 'M2', auto: false }] },
        server: { inputs: { M1: { state: 'handed', holder: 'B' }, M2: { state: 'handed', holder: 'B' } } },
      }),
      connect('A', 'home'),
      settle,
      // The paused queue waits on B as it waited in the cloud, until B's user sends it on.
      eq('B.execs', {}),
      act({ t: 'dispatchHeld', d: 'B' }),
      settle,
      eq('B.execs', { M1: 1 }),
      act({ t: 'dispatchHeld', d: 'B' }),
      settle,
      see({ starts: { M1: 1, M2: 1 }, B: { execs: { M1: 1, M2: 1 } } }),
    ),
  );

  add(
    'UX2-4: moving an already finished conversation to the cloud and back starts no new run (implementation-only: old model already passes)',
    NONE,
    ...idle,
    look('A'),
    ...moveBack('A'),
    eq('A.held', []),
    eq('A.allClosed', true),
    eq('A.execs', {}),
    eq('starts.$M', 1),
    act({ t: 'toCloud', d: 'A', folder: false }),
    x('A'),
    settle,
    see({ server: { run: null, ledger: ['$M'] }, starts: { $M: 1 }, A: { execs: {} } }),
    eq('server.inputOrder', ['$M']),
  );
});

group('what the second round of the eighth review found (R82)', () => {
  add(
    'R82-1: a run here the user agreed to while the server was offline ends with the application, and the revoke decides what the message is',
    NONE,
    ...createdLost,
    branch(
      ev('takeSlot'),
      ev('grant'),
      connect('A', 'off'),
      act({ t: 'runHere', d: 'A' }),
      act({ t: 'quit', d: 'A' }),
      // The agreement covered that one run, which never started; until the revoke answers, nobody knows what the cloud did.
      eq('A.messages.0.mark', 'unknown'),
      unavailable({ t: 'runHere', d: 'A' }),
      connect('A', 'home'),
      drive('A'),
      x('A'),
      okIs({ revoke: 'committed' }),
      // The cloud ran it: the message shows as the cloud's, with no way to run it here.
      eq('A.messages.0.mark', 'cloud'),
      see({ A: { copy: { linked: true } } }),
      unavailable({ t: 'runHere', d: 'A' }),
      settle,
      eq('starts.$M', 1),
      eq('A.execs', {}),
    ),
    branch(
      connect('A', 'off'),
      act({ t: 'runHere', d: 'A' }),
      act({ t: 'quit', d: 'A' }),
      eq('A.messages.0.mark', 'unknown'),
      connect('A', 'home'),
      drive('A'),
      x('A'),
      okIs({ revoke: 'withdrawn' }),
      // The cloud never runs it: the user may run it here.
      eq('A.messages.0.mark', 'notRun'),
      act({ t: 'runHere', d: 'A' }),
      settle,
      eq('starts.$M', 1),
      eq('A.execs.$M', 1),
    ),
  );

  add(
    "R82-2: a task that ran here and in the cloud stays this computer's conversation, and the cloud conversation is listed beside it",
    NONE,
    ...createdLost,
    ev('takeSlot'),
    ev('grant'),
    connect('A', 'off'),
    act({ t: 'runHere', d: 'A' }),
    act({ t: 'localStart', d: 'A' }),
    act({ t: 'localFinish', d: 'A' }),
    connect('A', 'home'),
    drive('A'),
    x('A'),
    okIs({ revoke: 'committed' }),
    see({ A: { copy: { linked: false, detached: true, ledger: ['$M'] }, otherConversation: true, messages: [{ messageId: '$M', mark: 'local' }] } }),
    settle,
    see({ A: { otherConversation: true, shown: [{ messageId: '$M', label: 'message' }] }, server: { writer: { at: 'cloud' }, ledger: ['$M'] } }),
    eq('starts.$M', 2),
  );

  add(
    'R82-3: inputs a removed computer never confirmed come back to a paused queue, and a computer that takes the conversation holds them for its user',
    local('M1', 'M2'),
    ...twoQueued,
    look('B'),
    ...downloadPackage('B'),
    lost('B'),
    see({ server: { writer: { at: 'device', device: 'B' }, inputs: { M1: { state: 'handed', holder: 'B', received: false } } } }),
    removeDevice('B'),
    see({ server: { paused: true, inputs: { M1: { state: 'queued', holder: null }, M2: { state: 'queued', holder: null } } } }),
    pair('B'),
    branch(
      // B goes on with the package it saved: its files once, its inputs as messages not sent yet.
      act({ t: 'resolve', d: 'B', op: 'toDevice', choice: 'continueHere' }),
      see({
        B: {
          copy: { linked: false, detached: true, writable: true },
          returned: [
            { messageId: 'M1', attachments: false, attachmentsComplete: true },
            { messageId: 'M2', attachments: false, attachmentsComplete: true },
          ],
        },
      }),
      look('A'),
      act({ t: 'reclaimHere', d: 'A' }),
      serve(0),
      reply(0),
      okIs({ place: 'taken' }),
      see({
        A: { copy: { writable: true }, held: [{ messageId: 'M1', auto: false }, { messageId: 'M2', auto: false }] },
        server: { writer: { at: 'device', device: 'A' }, inputs: { M1: { state: 'handed', holder: 'A' }, M2: { state: 'handed', holder: 'A' } } },
      }),
      settle,
      // The queue waits on A for its user, as it waited paused in the cloud.
      eq('A.execs', {}),
      see({ server: { inputs: { M1: { received: true }, M2: { received: true } } } }),
      act({ t: 'dispatchHeld', d: 'A' }),
      settle,
      act({ t: 'dispatchHeld', d: 'A' }),
      settle,
      see({ starts: { M1: 1, M2: 1 }, A: { execs: { M1: 1, M2: 1 } } }),
    ),
    branch(
      act({ t: 'resolve', d: 'B', op: 'toDevice', choice: 'abandon' }),
      look('B'),
      act({ t: 'reclaimHere', d: 'B' }),
      serve(0),
      reply(0),
      see({ B: { held: [{ messageId: 'M1', auto: false }, { messageId: 'M2', auto: false }] }, server: { writer: { at: 'device', device: 'B' } } }),
      // The first computer that asks takes the conversation.
      look('A'),
      unavailable({ t: 'reclaimHere', d: 'A' }),
      settle,
      act({ t: 'dispatchHeld', d: 'B' }),
      settle,
      act({ t: 'dispatchHeld', d: 'B' }),
      settle,
      see({ starts: { M1: 1, M2: 1 }, B: { execs: { M1: 1, M2: 1 } } }),
    ),
  );

  add(
    'R82-4: inputs a restored backup holds as handed to a computer removed since come back to a paused queue',
    local('M1', 'M2'),
    ...twoQueued,
    look('B'),
    ...downloadPackage('B'),
    lost('B'),
    ev('backup'),
    removeDevice('B'),
    ev('restore'),
    see({ server: { writer: { at: 'cloud', fromBackup: true }, paused: true, inputs: { M1: { state: 'queued', holder: null }, M2: { state: 'queued', holder: null } } } }),
    connect('A', 'home'),
    look('A'),
    raw('A', { kind: 'continue', requestId: 'c1' }),
    settle,
    see({ starts: { M1: 1, M2: 1 }, server: { ledger: ['M1', 'M2'] } }),
  );

  add(
    'R82-5: the attachments of an input handed to the cloud with its conversation are kept under the input, fetched after a move back, and cleared with the receipt',
    localWithFiles(['M1'], 'M1'),
    act({ t: 'toCloud', d: 'A', folder: false }),
    x('A'),
    x('A'),
    see({ server: { inputs: { M1: { state: 'queued', attachments: true } } } }),
    eq('server.uploads', [
      { conversation: 'this', messageId: null, used: true },
      { conversation: 'this', messageId: 'M1', used: true },
    ]),
    ev('prepFail'),
    look('B'),
    ...downloadPackage('B'),
    x('B'),
    eq('B.held.0.files', false),
    x('B'),
    eq('B.held.0.files', true),
    x('B'),
    see({ server: { inputs: { M1: { state: 'handed', received: true, hasBody: false } } } }),
    eq('server.uploads', [{ conversation: 'this', messageId: null, used: true }]),
    settle,
    eq('B.execs.M1', 1),
  );

  add(
    'R82-6: a message held for the user stays unstarted when the conversation goes to the cloud, until a user continues it',
    local('M1', 'M2'),
    ...twoQueued,
    ev('prepFail'),
    ...runToEnd,
    ...moveBack('A'),
    eq('A.held.0.auto', false),
    act({ t: 'toCloud', d: 'A', folder: false }),
    x('A'),
    see({ server: { inputs: { M1: { state: 'unstarted' } } } }),
    settle,
    see({ server: { ledger: ['M2'], inputs: { M1: { state: 'unstarted', freshStarts: 0 } } } }),
    raw('B', { kind: 'continue', requestId: 'c1' }),
    settle,
    see({ server: { ledger: ['M2', 'M1'] } }),
    eq('starts.M1', 1),
  );

  add(
    'R82-7: a paused queue moved back waits for the user on the computer that takes it',
    local('M1', 'M2'),
    ...twoQueued,
    raw('A', { kind: 'pause', requestId: 'p1' }),
    see({ server: { paused: true, run: null } }),
    look('B'),
    ...downloadPackage('B'),
    eq('server.move.manifest', waiting('M1', 'M2')),
    ...completeMove('B'),
    see({ B: { held: [{ messageId: 'M1', auto: false }, { messageId: 'M2', auto: false }] } }),
    settle,
    eq('B.execs', {}),
    act({ t: 'dispatchHeld', d: 'B' }),
    settle,
    see({ B: { execs: { M1: 1 }, held: [{ messageId: 'M2', auto: false }] } }),
  );

  add(
    'R82-8: after the user keeps both the conversation and the follow-up across a data-line change, a read-only result check updates the message without revoking it',
    NONE,
    ...cloudTaskRunning,
    look('A'),
    ...followUp('A', '$m'),
    x('A'),
    eq('answer', { type: 'error', code: 'busy' }),
    act({ t: 'deleteConversation', d: 'A' }),
    drive('A'),
    act({ t: 'loseRequest', n: 0 }),
    connect('A', 'away'),
    act({ t: 'resolve', d: 'A', op: 'deleteConversation', choice: 'keep' }),
    act({ t: 'resolve', d: 'A', op: 'followUp', choice: 'keep' }),
    eq('A.allClosed', true),
    connect('A', 'home'),
    settle,
    notSee({ server: { inputs: { $m: {} } } }),
    eq('A.messages.1.mark', 'notSent'),
    eq('A.returned', []),
  );

  add(
    'R82-9: an attachment copy kept across a restore is released once a later data line shows its message ran',
    NONE,
    ...idle,
    look('A'),
    ev('backup'),
    ...followUp('A', '$m', true),
    x('A'),
    x('A'),
    eq('A.attachmentCopies', ['$m']),
    ev('restore'),
    connect('A', 'home'),
    settle,
    // The restored line does not have the message: an undo may bring it back, so its copy stays.
    eq('A.attachmentCopies', ['$m']),
    ev('undoRestore'),
    connect('A', 'home'),
    settle,
    eq('server.paused', true),
    eq('A.attachmentCopies', ['$m']),
    raw('A', { kind: 'continue', requestId: 'c1' }),
    settle,
    eq('server.ledger', ['$M', '$m']),
    eq('A.attachmentCopies', []),
  );

  add(
    'R82-10: a computer that goes on with a saved package while its message still runs in the cloud lists that cloud conversation beside its own',
    NONE,
    cloudTaskRunning,
    act({ t: 'moveBack', d: 'A' }),
    x('A'),
    ev('moveReady'),
    x('A'),
    connect('A', 'away'),
    act({ t: 'resolve', d: 'A', op: 'toDevice', choice: 'continueHere' }),
    see({ A: { copy: { linked: false, detached: true }, otherConversation: true, shown: [], inSidebar: true } }),
    settle,
    see({ A: { copy: { linked: false, detached: true }, otherConversation: true, shown: [], otherShown: [{ messageId: '$M', label: 'message' }], inSidebar: true } }),
  );
});

group('what the freeze rule covers (FZ)', () => {
  add(
    'FZ-1: held inputs from before a restore freeze on reconnect and never auto-run alongside the restored cloud conversation',
    local('M1', 'M2'),
    ...twoQueued,
    ev('backup'),
    look('B'),
    ...moveBack('B'),
    ev('restore'),
    branch(
      settle,
      eq('starts.M1', 0),
      eq('starts.M2', 0),
      eq('server.paused', true),
      eq('B.execs', {}),
      see({ B: { copy: { frozenWritable: true }, held: [{ messageId: 'M1', frozen: true, auto: false }, { messageId: 'M2', frozen: true, auto: false }] } }),
      raw('A', { kind: 'continue', requestId: 'c1' }),
      settle,
      see({ starts: { M1: 1, M2: 1 }, server: { ledger: ['M1', 'M2'] }, B: { execs: {} } }),
    ),
    branch(
      connect('A', 'home'),
      look('A'),
      raw('A', { kind: 'pause', requestId: 'p1' }),
      raw('A', { kind: 'continue', requestId: 'c1' }),
      settle,
      see({ starts: { M1: 1, M2: 1 }, server: { ledger: ['M1', 'M2'] }, B: { execs: {}, copy: { frozenWritable: true } } }),
      act({ t: 'resolveCopy', d: 'B', choice: 'keepLocal' }),
      act({ t: 'heldToReturned', d: 'B' }),
      act({ t: 'dropReturned', d: 'B' }),
      act({ t: 'heldToReturned', d: 'B' }),
      act({ t: 'dropReturned', d: 'B' }),
      settle,
      see({ B: { copy: { linked: false, detached: true }, otherConversation: true, otherShown: [{ messageId: 'M1', label: 'message' }, { messageId: 'M2', label: 'message' }] } }),
    ),
  );

  add(
    'FZ-2: reclaimHere requires the latest snapshot version on the data line before taking over from a removed computer',
    NONE,
    ...idle,
    look('A'),
    ...followUp('A', '$m'),
    x('A'),
    look('A'),
    ...runToEnd,
    look('B'),
    ...moveBack('B'),
    removeDevice('B'),
    sync('A', 'list'),
    unavailable({ t: 'reclaimHere', d: 'A' }),
    look('A'),
    act({ t: 'reclaimHere', d: 'A' }),
    serve(0),
    reply(0),
    settle,
    eq('server.ledger', ['$M', '$m']),
    eq('A.copy.ledger', ['$M', '$m']),
  );

  add(
    'FZ-3: across restores, an older writable copy freezes and never withdraws an unstarted input of the restored backup',
    NONE,
    ...idle,
    ev('backup'),
    look('B'),
    ...moveBack('B'),
    connect('B', 'off'),
    ev('restore'),
    connect('A', 'home'),
    look('A'),
    ...followUp('A', '$m'),
    x('A'),
    ev('prepFail'),
    ev('backup'),
    ev('restore'),
    settle,
    eq('server.inputs.$m.state', 'unstarted'),
    see({ server: { paused: true, inputs: { $m: { state: 'unstarted', hasBody: true, frozen: true } } }, B: { copy: { frozenWritable: true } } }),
    act({ t: 'returnInput', d: 'A', messageId: '$m' }),
    x('A'),
    eq('A.returned', [{ messageId: '$m', attachments: false, attachmentsComplete: true }]),
  );

  add(
    'FZ-4: across restores, an older writable copy freezes without overwriting completed messages, and user reclaim delivers input bodies',
    NONE,
    ...idle,
    ev('backup'),
    look('B'),
    ...moveBack('B'),
    connect('B', 'off'),
    ev('restore'),
    connect('A', 'home'),
    look('A'),
    ...followUp('A', '$m'),
    x('A'),
    branch(
      ...runToEnd,
      ev('backup'),
      ev('restore'),
      settle,
      eq('server.ledger', ['$M', '$m']),
      act({ t: 'resolveCopy', d: 'B', choice: 'useCloud' }),
      look('B'),
      act({ t: 'reclaimHere', d: 'B' }),
      serve(0),
      reply(0),
      settle,
      eq('server.ledger', ['$M', '$m']),
      eq('B.copy.ledger', ['$M', '$m']),
    ),
    branch(
      ev('backup'),
      ev('restore'),
      connect('A', 'home'),
      look('A'),
      act({ t: 'reclaimHere', d: 'A' }),
      serve(0),
      reply(0),
      see({ A: { copy: { writable: true, inputs: [{ messageId: '$m', state: 'handed', content: true }] }, held: [{ messageId: '$m', auto: false }] } }),
      connect('B', 'home'),
      act({ t: 'resolveCopy', d: 'B', choice: 'keepLocal' }),
      settle,
      eq('A.execs', {}),
    ),
  );

  add(
    'FZ-5: a handed input cannot be returned or handed back to the cloud on its live data line before its receipt is confirmed',
    local('M1', 'M2'),
    ...twoQueued,
    ev('prepFail'),
    ...runToEnd,
    raw('A', { kind: 'pause', requestId: 'p0' }),
    look('A'),
    ...downloadPackage('A'),
    lost('A'),
    removeDevice('A'),
    look('B'),
    act({ t: 'reclaimHere', d: 'B' }),
    serve(0),
    reply(0),
    unavailable({ t: 'heldToReturned', d: 'B' }),
    unavailable({ t: 'toCloud', d: 'B', folder: false }),
    sync('B', 'read'),
    see({ B: { held: [{ messageId: 'M1', acknowledged: true }] }, server: { inputs: { M1: { state: 'handed', received: true } } } }),
    act({ t: 'heldToReturned', d: 'B' }),
    act({ t: 'dropReturned', d: 'B' }),
    act({ t: 'toCloud', d: 'B', folder: false }),
    x('B'),
    removeDevice('B'),
    pair('A'),
    act({ t: 'resolve', d: 'A', op: 'toDevice', choice: 'abandon' }),
    look('A'),
    ...followUp('A', '$m3'),
    x('A'),
    settle,
    eq('starts.M1', 0),
    eq('server.ledger', ['M2', '$m3']),
  );

  add(
    'FZ-6: an unstarted message from an unconfirmed move keeps its unstarted status across device removal and restore, freezing until decided',
    local('M1', 'M2'),
    ...twoQueued,
    ev('prepFail'),
    ...runToEnd,
    look('B'),
    ...downloadPackage('B'),
    lost('B'),
    ev('backup'),
    removeDevice('B'),
    ev('restore'),
    connect('A', 'home'),
    look('A'),
    eq('server.inputs.M1.state', 'unstarted'),
    see({ server: { paused: true, inputs: { M1: { state: 'unstarted', frozen: true } } } }),
    ...followUp('A', '$m3'),
    x('A'),
    eq('answer', { type: 'error', code: 'busy' }),
    act({ t: 'returnOp', d: 'A' }),
    x('A'),
    act({ t: 'returnInput', d: 'A', messageId: 'M1' }),
    x('A'),
    act({ t: 'sendReturned', d: 'A' }),
    bind('$m4', 'A.lastMessage'),
    settle,
    eq('starts.M1', 0),
    eq('server.ledger', ['M2', '$m4']),
  );

  add(
    'FZ-7: messages deleted by the user after confirming receipt stay withdrawn in backups taken afterwards and never resurrect on restore',
    local('M1', 'M2'),
    ...twoQueued,
    raw('A', { kind: 'pause', requestId: 'p0' }),
    look('A'),
    ...downloadPackage('A'),
    lost('A'),
    removeDevice('A'),
    look('B'),
    act({ t: 'reclaimHere', d: 'B' }),
    serve(0),
    reply(0),
    unavailable({ t: 'heldToReturned', d: 'B' }),
    sync('B', 'read'),
    act({ t: 'heldToReturned', d: 'B' }),
    act({ t: 'dropReturned', d: 'B' }),
    act({ t: 'heldToReturned', d: 'B' }),
    act({ t: 'dropReturned', d: 'B' }),
    act({ t: 'toCloud', d: 'B', folder: false }),
    x('B'),
    ev('backup'),
    removeDevice('B'),
    pair('A'),
    ev('restore'),
    connect('A', 'home'),
    act({ t: 'resolve', d: 'A', op: 'toDevice', choice: 'abandon' }),
    look('A'),
    raw('A', { kind: 'continue', requestId: 'c1' }),
    settle,
    eq('server.ledger', []),
    eq('starts.M1', 0),
    eq('starts.M2', 0),
  );

  add(
    'FZ-8: the sender keeps its attachment copy while a message is handed to another computer until the message enters the server message file',
    NONE,
    ...idle,
    look('A'),
    ...followUp('A', '$m', true),
    x('A'),
    x('A'),
    act({ t: 'moveOriginal', d: 'A', messageId: '$m' }),
    branch(
      look('B'),
      ...moveBack('B'),
      exchangeIfOpen('B', 'toDevice'),
      look('A'),
      eq('A.attachmentCopies', ['$m']),
      act({ t: 'toCloud', d: 'B', folder: false }),
      x('B'),
      x('B'),
      ev('prepFail'),
      settle,
      act({ t: 'returnInput', d: 'A', messageId: '$m' }),
      x('A'),
      eq('A.returned', [{ messageId: '$m', attachments: true, attachmentsComplete: true }]),
    ),
    branch(
      look('B'),
      ...downloadPackage('B'),
      lost('B'),
      look('A'),
      eq('A.attachmentCopies', ['$m']),
      ev('backup'),
      removeDevice('B'),
      ev('restore'),
      connect('A', 'home'),
      look('A'),
      raw('A', { kind: 'continue', requestId: 'c1' }),
      ev('prepFail'),
      settle,
      act({ t: 'returnInput', d: 'A', messageId: '$m' }),
      x('A'),
      eq('A.returned', [{ messageId: '$m', attachments: true, attachmentsComplete: true }]),
    ),
  );

  add(
    'FZ-9: a move completion learnt after continueHere preserves the detached local conversation and fetches attachments before confirming receipt',
    NONE,
    ...idle,
    look('A'),
    ...followUp('A', '$m', true),
    x('A'),
    x('A'),
    raw('A', { kind: 'pause', requestId: 'p1' }),
    look('B'),
    ...downloadPackage('B'),
    lost('B'),
    connect('B', 'away'),
    act({ t: 'resolve', d: 'B', op: 'toDevice', choice: 'continueHere' }),
    branch(
      connect('B', 'home'),
      settle,
      eq('B.copy.linked', false),
      see({ B: { copy: { linked: false, detached: true }, held: [{ messageId: '$m', files: true, frozen: true, acknowledged: true }] } }),
      eq('B.returned', []),
      act({ t: 'heldToReturned', d: 'B' }),
      eq('B.returned', [{ messageId: '$m', attachments: true, attachmentsComplete: true }]),
    ),
    act({ t: 'sendReturned', d: 'B' }),
    bind('$bLocal', 'B.lastMessage'),
    act({ t: 'dispatchHeld', d: 'B' }),
    act({ t: 'localStart', d: 'B' }),
    act({ t: 'localFinish', d: 'B' }),
    connect('B', 'home'),
    settle,
    eq('B.copy.ledger', ['$M', '$bLocal']),
    eq('B.copy.linked', false),
  );

  add(
    'FZ-10: pairing again after continueHere freezes unpacked held inputs and voids earlier local-execution consent',
    local('M1'),
    act({ t: 'toCloud', d: 'A', folder: false }),
    lost('A'),
    ev('takeSlot'),
    ev('grant'),
    removeDevice('A'),
    x('A'),
    act({ t: 'resolve', d: 'A', op: 'toCloud', choice: 'continueHere' }),
    pair('A'),
    settle,
    eq('starts.M1', 1),
    eq('A.execs', {}),
    see({ A: { held: [{ messageId: 'M1', frozen: true, auto: false }] } }),
  );

  add(
    'FZ-11: quitting before a consented post-freeze local run starts returns the task to decisions with its choices available',
    NONE,
    act({ t: 'create', d: 'A' }),
    bind('$M', 'A.lastMessage'),
    lost('A'),
    removeDevice('A'),
    pair('A'),
    act({ t: 'resolve', d: 'A', op: 'createTask', choice: 'runHere' }),
    act({ t: 'quit', d: 'A' }),
    settle,
    eq('A.allClosed', false),
    act({ t: 'resolve', d: 'A', op: 'createTask', choice: 'runHere' }),
    settle,
    eq('A.execs.$M', 1),
  );

  add(
    'FZ-12: a restore after quitting an unstarted offline local run freezes the task in decisions for the user to choose on the new data line',
    NONE,
    act({ t: 'create', d: 'A' }),
    bind('$M', 'A.lastMessage'),
    ev('backup'),
    lost('A'),
    connect('A', 'off'),
    act({ t: 'runHere', d: 'A' }),
    act({ t: 'quit', d: 'A' }),
    ev('restore'),
    settle,
    eq('A.allClosed', false),
    act({ t: 'resolve', d: 'A', op: 'createTask', choice: 'runHere' }),
    settle,
    eq('A.execs.$M', 1),
  );

  add(
    'FZ-13: choosing abandon on a frozen follow-up and keep on a frozen delete revokes the abandoned follow-up while keeping the conversation',
    NONE,
    ...idle,
    look('A'),
    ...followUp('A', '$m'),
    lost('A'),
    act({ t: 'deleteConversation', d: 'A' }),
    drive('A'),
    act({ t: 'loseRequest', n: 0 }),
    connect('A', 'away'),
    act({ t: 'resolve', d: 'A', op: 'followUp', choice: 'abandon' }),
    act({ t: 'resolve', d: 'A', op: 'deleteConversation', choice: 'keep' }),
    connect('A', 'home'),
    x('A'),
    settle,
    eq('server.ledger', ['$M']),
    see({ server: { inputs: { $m: { state: 'withdrawn', freshStarts: 0 } } } }),
  );

  add(
    'FZ-14: a new task that ran in the cloud before another computer deleted the conversation stays visible in a detached local conversation',
    NONE,
    act({ t: 'create', d: 'A' }),
    bind('$M', 'A.lastMessage'),
    lost('A'),
    ...runToEnd,
    look('B'),
    act({ t: 'deleteConversation', d: 'B' }),
    x('B'),
    act({ t: 'runHere', d: 'A' }),
    x('A'),
    settle,
    eq('A.shown', [{ messageId: '$M', label: 'message' }]),
    eq('A.inSidebar', true),
    see({ A: { copy: { linked: false, detached: true, ledger: ['$M'] }, messages: [{ messageId: '$M', mark: 'cloud' }] } }),
  );

  add(
    'FZ-15: frozen handoff and move records with saved conclusions offer only choices consistent with those saved conclusions',
    NONE,
    branch(
      ...created,
      look('A'),
      look('B'),
      ...downloadPackage('B'),
      act({ t: 'returnInput', d: 'A', messageId: '$M' }),
      x('A'),
      ask('B'),
      act({ t: 'replyQuit', n: 0 }),
      connect('B', 'away'),
      unavailable({ t: 'resolve', d: 'B', op: 'toDevice', choice: 'continueHere' }),
      act({ t: 'resolve', d: 'B', op: 'toDevice', choice: 'abandon' }),
      eq('B.returned', []),
      settle,
    ),
    branch(
      ...idle,
      ...moveBack('A'),
      act({ t: 'toCloud', d: 'A', folder: false }),
      ask('A'),
      act({ t: 'replyQuit', n: 0 }),
      removeDevice('A'),
      pair('A'),
      unavailable({ t: 'resolve', d: 'A', op: 'toCloud', choice: 'continueHere' }),
      act({ t: 'resolve', d: 'A', op: 'toCloud', choice: 'keep' }),
      settle,
    ),
  );

  add(
    'FZ-16: a detached local conversation never displays stale cloud-marked messages absent from its package and the restored server, and supports sendReturned',
    NONE,
    ...idle,
    ev('backup'),
    look('A'),
    ...followUp('A', '$m'),
    x('A'),
    ev('takeSlot'),
    ev('grant'),
    ...followUp('A', '$r'),
    act({ t: 'returnOp', d: 'A' }),
    look('A'),
    ...downloadPackage('A'),
    ev('restore'),
    connect('A', 'home'),
    act({ t: 'resolve', d: 'A', op: 'toDevice', choice: 'continueHere' }),
    settle,
    eq('A.shown', [{ messageId: '$M', label: 'message' }]),
    eq('A.otherShown', [{ messageId: '$M', label: 'message' }]),
    act({ t: 'sendReturned', d: 'A' }),
    bind('$local', 'A.lastMessage'),
    settle,
    eq('A.execs.$local', 1),
    eq('A.shown', [
      { messageId: '$M', label: 'message' },
      { messageId: '$local', label: 'message' },
    ]),
  );

  add(
    'FZ-17: reconnecting to the original data line keeps frozen records frozen until the user decides, and sendReturned works on a detached local conversation',
    NONE,
    act({ t: 'create', d: 'A', attach: true }),
    bind('$M', 'A.lastMessage'),
    act({ t: 'event', event: { type: 'fill' } }),
    x('A'),
    see({ A: { open: { createTask: { state: 'blocked' } } } }),
    act({ t: 'event', event: { type: 'free' } }),
    act({ t: 'retryUpload', d: 'A' }),
    connect('A', 'away'),
    connect('A', 'home'),
    settle,
    eq('starts', {}),
    eq('A.allClosed', false),
    act({ t: 'resolve', d: 'A', op: 'createTask', choice: 'runHere' }),
    settle,
    eq('A.execs.$M', 1),
  );

  add(
    'FZ-18: frozen writable copy and frozen held input remain independently decidable alongside frozen records',
    NONE,
    branch(
      ...idle,
      ev('backup'),
      look('A'),
      ...moveBack('A'),
      act({ t: 'toCloud', d: 'A', folder: true }),
      ev('restore'),
      connect('A', 'home'),
      settle,
      act({ t: 'resolveCopy', d: 'A', choice: 'keepLocal' }),
      see({ A: { copy: { linked: false, detached: true, writable: true } } }),
      act({ t: 'resolve', d: 'A', op: 'toCloud', choice: 'continueHere' }),
      settle,
    ),
    branch(
      ...idle,
      ...followUp('A', '$m', true),
      x('A'),
      x('A'),
      look('B'),
      act({ t: 'moveBack', d: 'B' }),
      x('B'),
      ev('moveReady'),
      x('B'),
      x('B'),
      eq('B.held.0.files', false),
      connect('B', 'away'),
      connect('B', 'home'),
      settle,
      eq('B.execs', {}),
      eq('B.held.0.files', true),
      eq('B.held.0.acknowledged', true),
      act({ t: 'heldToReturned', d: 'B' }),
      eq('B.returned', [{ messageId: '$m', attachments: true, attachmentsComplete: true }]),
      act({ t: 'resolve', d: 'B', op: 'toDevice', choice: 'continueHere' }),
      settle,
    ),
  );

  add(
    'FZ-19: removing an involved device pauses the conversation and freezes unfinished inputs until a user continues or reclaims',
    local('M1', 'M2'),
    ...twoQueued,
    branch(
      look('B'),
      ...downloadPackage('B'),
      removeDevice('B'),
      see({ server: { paused: true, run: null, inputs: { M1: { state: 'queued', frozen: true }, M2: { state: 'queued', frozen: true } } } }),
      settle,
      eq('starts', { M1: 0, M2: 0 }),
      look('A'),
      raw('A', { kind: 'continue', requestId: 'c1' }),
      settle,
      eq('starts', { M1: 1, M2: 1 }),
      eq('server.ledger', ['M1', 'M2']),
    ),
    branch(
      look('B'),
      ...downloadPackage('B'),
      lost('B'),
      removeDevice('B'),
      see({ server: { paused: true, run: null, inputs: { M1: { frozen: true }, M2: { frozen: true } } } }),
      settle,
      eq('starts', { M1: 0, M2: 0 }),
      look('A'),
      act({ t: 'reclaimHere', d: 'A' }),
      serve(0),
      reply(0),
      settle,
      eq('A.execs', {}),
      eq('A.held.0.messageId', 'M1'),
      eq('A.held.1.messageId', 'M2'),
    ),
  );

  add(
    'FZ-20: a post-freeze revoke freezes on a second data-line change without sending revokeMove or revokeInput before a new decision',
    NONE,
    branch(
      ...created,
      look('B'),
      ...downloadPackage('B'),
      connect('B', 'away'),
      act({ t: 'resolve', d: 'B', op: 'toDevice', choice: 'continueHere' }),
      connect('B', 'home'),
      connect('B', 'away'),
      connect('B', 'home'),
      settle,
      eq('server.closedMoves', []),
      eq('B.allClosed', false),
      act({ t: 'resolve', d: 'B', op: 'revoke', choice: 'abandon' }),
      settle,
      see({ server: { closedMoves: [{ device: 'B', end: 'cancelled' }] } }),
      eq('B.allClosed', true),
    ),
    branch(
      ...createdLost,
      connect('A', 'away'),
      act({ t: 'resolve', d: 'A', op: 'createTask', choice: 'abandon' }),
      connect('A', 'home'),
      connect('A', 'away'),
      connect('A', 'home'),
      settle,
      eq('server.commands', ['create']),
      eq('A.allClosed', false),
      act({ t: 'resolve', d: 'A', op: 'revoke', choice: 'keep' }),
      settle,
      eq('server.commands', ['create']),
      see({ A: { copy: { linked: true } } }),
    ),
    branch(
      ...idle,
      look('B'),
      ...moveBack('B'),
      ...followUp('A', '$m', true),
      x('A'),
      x('A'),
      connect('A', 'away'),
      act({ t: 'resolve', d: 'A', op: 'followUp', choice: 'abandon' }),
      settle,
      eq('server.uploads', []),
      eq('A.allClosed', true),
    ),
  );

  add(
    'FZ-21: keeping a frozen task whose request never arrived updates unknown via commands.result, while unasked uploads cannot be kept',
    NONE,
    branch(
      act({ t: 'create', d: 'A' }),
      bind('$M', 'A.lastMessage'),
      drive('A'),
      act({ t: 'loseRequest', n: 0 }),
      connect('A', 'away'),
      connect('A', 'off'),
      act({ t: 'resolve', d: 'A', op: 'createTask', choice: 'keep' }),
      eq('A.messages.0.mark', 'unknown'),
      settle,
      eq('A.messages.0.mark', 'notRun'),
      see({ A: { copy: { linked: true, writable: true } } }),
    ),
    branch(
      ...idle,
      ...followUp('A', '$m', true),
      x('A'),
      connect('A', 'away'),
      unavailable({ t: 'resolve', d: 'A', op: 'followUp', choice: 'keep' }),
      act({ t: 'resolve', d: 'A', op: 'followUp', choice: 'abandon' }),
      eq('A.messages.1.mark', 'notSent'),
      settle,
      eq('server.uploads', []),
    ),
  );

  add(
    'FZ-22: deleting a detached local conversation clears beside-listed cloud state, and a frozen task with a saved conclusion waits for a user choice',
    NONE,
    branch(
      ...idle,
      look('A'),
      ...downloadPackage('A'),
      connect('A', 'away'),
      act({ t: 'resolve', d: 'A', op: 'toDevice', choice: 'continueHere' }),
      connect('A', 'home'),
      x('A'),
      eq('A.otherConversation', true),
      act({ t: 'deleteConversation', d: 'A' }),
      eq('A.copy', null),
      eq('A.otherConversation', false),
      settle,
      eq('A.otherConversation', false),
    ),
    branch(
      act({ t: 'create', d: 'A' }),
      bind('$M', 'A.lastMessage'),
      ask('A'),
      act({ t: 'replyQuit', n: 0 }),
      removeDevice('A'),
      pair('A'),
      settle,
      eq('A.allClosed', false),
      act({ t: 'resolve', d: 'A', op: 'createTask', choice: 'keep' }),
      settle,
      eq('A.allClosed', true),
      see({ A: { copy: { linked: true } } }),
    ),
  );

  add(
    'FZ-23: across a second restore of an earlier backup, a withdrawn input formerly handed to a removed computer stays withdrawn',
    local('M1', 'M2'),
    ...twoQueued,
    ev('prepFail'),
    ...runToEnd,
    look('B'),
    ...downloadPackage('B'),
    lost('B'),
    ev('backup'),
    removeDevice('B'),
    ev('restore'),
    connect('A', 'home'),
    look('A'),
    act({ t: 'returnInput', d: 'A', messageId: 'M1' }),
    connect('A', 'away'),
    act({ t: 'resolve', d: 'A', op: 'revoke', choice: 'return' }),
    settle,
    see({ server: { inputs: { M1: { state: 'withdrawn' } } }, A: { returned: [{ messageId: 'M1' }] } }),
    ev('restore'),
    settle,
    see({ server: { inputs: { M1: { state: 'withdrawn' } } }, A: { shown: [{ messageId: 'M2', label: 'message' }] } }),
  );
});
