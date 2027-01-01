import { expect } from 'vitest';
import { inSidebar, otherShownMessages, shownMessages } from './desktop.ts';
import { localWithHeld } from './scenarios.ts';
import type { Act, DeviceView, Expectation, OpView, Sequence, Start, Step, WorldView } from './sequence.ts';
import { valueAt } from './sequence.ts';
import type { Action, Device, DeviceId, Op, OpKind, World } from './types.ts';
import { DEVICES } from './types.ts';
import { check, emptyWorld, settle, step } from './world.ts';

/** What the runner needs of a model. The proof that a case fails on earlier rules hands in the older model. */
export interface ModelApi {
  emptyWorld: () => World;
  localWithHeld: (messageIds: string[], attached: string[]) => World;
  step: (w: World, a: Action) => World | null;
  check: (w: World) => string[];
  settle: (w: World) => { world: World; problems: string[] };
  // Reads the view from the model's own state.
  view: (w: World) => WorldView;
}

export const MODEL: ModelApi = { emptyWorld, localWithHeld, step, check, settle: (w) => settle(w), view: (w) => viewOf(w) };

export interface RunOptions {
  // Called when the sequence expects an action to be unavailable and the model offers it: the step is taken and
  // the sequence goes on. Without it, an available action fails the sequence.
  onAvailable?: (where: string, act: Act) => void;
}

interface Line {
  w: World;
  labels: Map<string, string>;
  saved: Map<string, WorldView>;
}

/** Runs the sequence on the model, checks every state it passes, and returns those states in order. */
export function runSequence(seq: Sequence, api: ModelApi = MODEL, options: RunOptions = {}): World[] {
  const states: World[] = [];
  const runner = new Runner(api, options, states);
  runner.line({ w: runner.start(seq.start), labels: new Map(), saved: new Map() }, seq.steps, '');
  return states;
}

class Runner {
  private readonly api: ModelApi;
  private readonly options: RunOptions;
  private readonly states: World[];

  constructor(api: ModelApi, options: RunOptions, states: World[]) {
    this.api = api;
    this.options = options;
    this.states = states;
  }

  start(start: Start): World {
    const w = start.conversation === 'none' ? this.api.emptyWorld() : this.api.localWithHeld(start.held, start.attached ?? []);
    this.verify(w, 'the start');
    return w;
  }

  /** Takes the steps of one line; a line that does not end at rest is brought to rest. */
  line(at: Line, steps: Step[], prefix: string): void {
    const line = at;
    steps.forEach((s, n) => this.take(line, s, `${prefix}step ${n + 1}`));
    if (!('settle' in (steps[steps.length - 1] ?? {}))) this.settle(line, `${prefix}the end`);
  }

  private take(line: Line, s: Step, where: string): void {
    if ('do' in s) this.apply(line, resolveAct(line, s.do), where);
    else if ('exchange' in s) {
      this.ask(line, s.exchange, { t: 'drive', d: s.exchange }, where);
      if (s.answer === 'arrives') this.apply(line, { t: 'reply', n: line.w.replies.length - 1 }, where);
      if (s.answer === 'lost') this.apply(line, { t: 'loseReply', n: line.w.replies.length - 1 }, where);
    } else if ('upload' in s) {
      this.ask(line, s.upload, { t: 'driveUpload', d: s.upload }, where);
      this.apply(line, { t: 'reply', n: line.w.replies.length - 1 }, where);
    } else if ('sync' in s) this.sync(line, s.sync, s.kind, where);
    else if ('look' in s) {
      this.sync(line, s.look, 'list', where);
      for (let i = 0; i < 3; i += 1) this.sync(line, s.look, 'read', where);
      for (const cid of Object.keys(line.w.devices[s.look].extra ?? {}).sort()) {
        for (let i = 0; i < 3; i += 1) this.sync(line, s.look, 'read', where, cid);
      }
    } else if ('exchangeIfOpen' in s) {
      if (openOf(line.w.devices[s.exchangeIfOpen], s.op)) this.take(line, { exchange: s.exchangeIfOpen, answer: 'arrives' }, where);
    } else if ('bind' in s) {
      if (!s.bind.startsWith('$')) throw new Error(`${where}: a label starts with $: ${s.bind}`);
      const value = valueAt(this.api.view(line.w), s.at);
      if (typeof value !== 'string') throw new Error(`${where}: ${s.at} is ${JSON.stringify(value)}, not an id`);
      line.labels = new Map(line.labels).set(s.bind, value);
    } else if ('expect' in s) this.expectation(line, s.expect, where);
    else if ('branch' in s) this.line({ ...line }, s.branch, `${where} > `);
    else this.settle(line, where);
  }

  private apply(line: Line, a: Action, where: string): void {
    const next = this.api.step(line.w, a);
    if (!next) throw new Error(`${where}: the step is not available: ${JSON.stringify(a)}`);
    this.advance(line, next, where);
  }

  private advance(line: Line, next: World, where: string): void {
    line.w = next;
    this.states.push(next);
    this.verify(next, where);
  }

  private verify(w: World, where: string): void {
    const problems = this.api.check(w);
    if (problems.length > 0) throw new Error(`${where}: ${problems.join('; ')}`);
  }

  /** The computer writes a request and the server decides it; the answer stays on its way. */
  private ask(line: Line, d: DeviceId, write: Action, where: string): void {
    const before = line.w.requests.length;
    this.apply(line, write, where);
    if (line.w.requests.length === before) throw new Error(`${where}: ${d} had nothing to send`);
    this.apply(line, { t: 'serve', n: line.w.requests.length - 1 }, where);
  }

  private sync(line: Line, d: DeviceId, kind: 'list' | 'read' | 'mirror' | 'reclaim', where: string, conversationId?: string): void {
    const act: Action = conversationId !== undefined && kind !== 'list' ? { t: kind, d, conversationId } : { t: kind, d };
    const sent = this.api.step(line.w, act);
    if (!sent) return;
    this.advance(line, sent, where);
    const replies = line.w.replies.length;
    this.apply(line, { t: 'serve', n: line.w.requests.length - 1 }, where);
    if (line.w.replies.length > replies) this.apply(line, { t: 'reply', n: line.w.replies.length - 1 }, where);
  }

  private settle(line: Line, where: string): void {
    const { world, problems } = this.api.settle(line.w);
    if (problems.length > 0) throw new Error(`${where}, brought to rest: ${problems.join('; ')}`);
    line.w = world;
  }

  private expectation(line: Line, e: Expectation, where: string): void {
    if ('unavailable' in e) {
      const a = resolveAct(line, e.unavailable);
      const next = this.api.step(line.w, a);
      if (!next) return;
      if (!this.options.onAvailable) throw new Error(`${where}: the step is available: ${JSON.stringify(e.unavailable)}`);
      this.options.onAvailable(where, e.unavailable);
      this.advance(line, next, where);
      return;
    }
    const view = this.shownView(line);
    if ('save' in e) {
      line.saved = new Map(line.saved).set(e.save, view);
      return;
    }
    if ('view' in e) expect(view, where).toMatchObject(e.view);
    else if ('notView' in e) expect(view, where).not.toMatchObject(e.notView);
    else if ('equals' in e) expect(valueAt(view, e.at), `${where}: ${e.at}`).toEqual(e.equals);
    else {
      const saved = line.saved.get(e.compare);
      if (!saved) throw new Error(`${where}: no view is saved as ${e.compare}`);
      const now = valueAt(view, e.at);
      const then = valueAt(saved, e.savedAt ?? e.at);
      const message = `${where}: ${e.at} against ${e.compare}.${e.savedAt ?? e.at}`;
      if (e.is === 'greater') expect(now, message).toBeGreaterThan(then as number);
      else if (e.is === 'same') expect(now, message).toEqual(then);
      else expect(now, message).not.toEqual(then);
    }
  }

  /** The view with every bound id written as its label. */
  private shownView(line: Line): WorldView {
    const labelOf = new Map([...line.labels].map(([label, id]) => [id, label]));
    return mapStrings(this.api.view(line.w), (s) => {
      if (labelOf.has(s)) return labelOf.get(s)!;
      const idx = s.indexOf(':');
      if (idx > 0 && labelOf.has(s.slice(idx + 1))) return `${s.slice(0, idx)}:${labelOf.get(s.slice(idx + 1))}`;
      return s;
    });
  }
}

/** The action with the ids its labels stand for. */
function resolveAct(line: Line, a: Act): Action {
  return mapStrings(a, (s) => {
    if (!s.startsWith('$')) return s;
    const id = line.labels.get(s);
    if (id === undefined) throw new Error(`no id is bound to ${s}`);
    return id;
  });
}

function mapStrings<T>(value: T, f: (s: string) => string): T {
  if (typeof value === 'string') return f(value) as T;
  if (Array.isArray(value)) return value.map((v: unknown) => mapStrings(v, f)) as T;
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [f(k), mapStrings(v, f)])) as T;
  return value;
}

function openOf(dev: Device, kind: OpKind): Op | undefined {
  return dev.ops.find((o) => !o.closed && o.kind === kind);
}

function opView(o: Op): OpView {
  return {
    kind: o.kind,
    state: o.state,
    closed: o.closed,
    asked: o.asked,
    then: o.then,
    requestId: o.requestId,
    beginRequestId: o.beginRequestId,
    seen: o.seen,
    uploaded: o.uploaded,
    packageVersion: o.content === null ? null : o.content.packageVersion,
    manifest: o.content === null ? null : o.content.manifest,
    pkg: o.pkg === null ? null : { digest: o.pkg.digest, rows: o.pkg.rows.map((r) => r.messageId) },
  };
}

function byKind(ops: Op[]): Partial<Record<OpKind, OpView>> {
  const found: Partial<Record<OpKind, OpView>> = {};
  for (const o of ops) if (found[o.kind] === undefined) found[o.kind] = opView(o);
  return found;
}

function deviceView(dev: Device): DeviceView {
  const copy = dev.copy;
  const reading = dev.reading;
  return {
    open: byKind(dev.ops.filter((o) => !o.closed)),
    first: byKind(dev.ops),
    openList: dev.ops.filter((o) => !o.closed).map((o) => ({ kind: o.kind, then: o.then })),
    allClosed: dev.ops.every((o) => o.closed),
    held: dev.held.map((h) => ({
      messageId: h.messageId,
      state: h.state,
      auto: h.auto,
      acknowledged: h.acknowledged,
      attachments: h.attachments,
      files: h.files,
      handoff: h.handoff,
    })),
    returned: dev.returned.map((r) => ({
      messageId: r.messageId,
      attachments: r.attachments,
      attachmentsComplete: r.attachmentsComplete,
      mayHaveRun: r.mayHaveRun,
      ...(r.sourceConversationId !== undefined ? { sourceConversationId: r.sourceConversationId } : {}),
    })),
    messages: dev.messages.map((m) => ({ messageId: m.messageId, mark: m.mark })),
    lastMessage: dev.lastMessageId ?? (dev.messages.length === 0 ? null : dev.messages[dev.messages.length - 1].messageId),
    copies: dev.copies.map((cp) => ({
      id: cp.id,
      ledger: [...cp.ledger],
      returned: cp.returned.map((r) => ({
        messageId: r.messageId,
        attachments: r.attachments,
        attachmentsComplete: r.attachmentsComplete,
        mayHaveRun: r.mayHaveRun,
        ...(r.sourceConversationId !== undefined ? { sourceConversationId: r.sourceConversationId } : {}),
      })),
      running: cp.running ? { ...cp.running } : null,
      goalPaused: cp.goalPaused,
    })),
    shown: shownMessages(dev),
    otherShown: otherShownMessages(dev),
    inSidebar: inSidebar(dev),
    copy:
      copy === null
        ? null
        : {
            linked: copy.linked,
            detached: copy.detached,
            writable: copy.writable,
            version: copy.version,
            ledger: [...copy.ledger],
            inputs: copy.inputs.map((i) => ({ messageId: i.messageId, state: i.state, content: i.content, sourceKind: i.sourceKind })),
            run: copy.run,
            goal: copy.goal,
            paused: copy.paused,
            installedPackage: copy.installedPackage,
          },
    reading: reading === null ? null : { received: reading.received, chunks: reading.snapshot.chunks, version: reading.snapshot.version },
    listed: dev.listed === null ? null : { exists: dev.listed.exists, contentRevision: dev.listed.now.contentRevision },
    knownDeleted: dev.knownDeleted,
    execs: { ...dev.execs },
    attachmentCopies: dev.attachmentCopies.map((x) => x.messageId),
    notices: [...dev.notices],
    restoredHere: dev.restoredHere.length,
    otherConversation: dev.otherConversation,
    extra: Object.fromEntries(
      Object.entries(dev.extra ?? {}).map(([cid, sl]) => [
        cid,
        {
          shown: shownMessages(dev, cid),
          copy:
            sl.copy === null
              ? null
              : {
                  linked: sl.copy.linked,
                  detached: sl.copy.detached,
                  writable: sl.copy.writable,
                  version: sl.copy.version,
                  ledger: [...sl.copy.ledger],
                  inputs: sl.copy.inputs.map((i) => ({
                    messageId: i.messageId,
                    state: i.state,
                    content: i.content,
                    sourceKind: i.sourceKind,
                  })),
                  run: sl.copy.run,
                  goal: sl.copy.goal,
                  paused: sl.copy.paused,
                  installedPackage: sl.copy.installedPackage,
                },
          returned: sl.returned.map((r) => ({
            messageId: r.messageId,
            attachments: r.attachments,
            attachmentsComplete: r.attachmentsComplete,
            mayHaveRun: r.mayHaveRun,
            ...(r.sourceConversationId !== undefined ? { sourceConversationId: r.sourceConversationId } : {}),
          })),
          held: sl.held.map((h) => ({
            messageId: h.messageId,
            state: h.state,
            auto: h.auto,
            acknowledged: h.acknowledged,
            attachments: h.attachments,
            files: h.files,
            handoff: h.handoff,
          })),
        },
      ]),
    ),
  };
}

/** What the model's state shows of the protocol: the server's records and each computer's records. */
export function viewOf(w: World): WorldView {
  const s = w.server;
  const c = s.conv;
  const inputs: WorldView['server']['inputs'] = {};
  for (const i of c.inputs) {
    inputs[i.messageId] = {
      state: i.state,
      holder: i.holder,
      handoff: i.handoff,
      received: i.received,
      hasBody: i.hasBody,
      attachments: i.attachments,
      waits: i.waits,
      sourceKind: i.sourceKind,
      launches: i.launches.map((l) => l.mode),
      freshStarts: i.launches.filter((l) => l.mode === 'new').length,
    };
  }
  const order = [...c.inputs].sort((a, b) => a.position - b.position).map((i) => i.messageId);
  const spawned: WorldView['server']['spawned'] = {};
  const spawnedLedgers: string[][] = [];
  const spawnedFreshStarts: Record<string, number> = {};
  for (const [convId, sc] of Object.entries(s.spawned)) {
    const scOrder = [...sc.inputs].sort((a, b) => a.position - b.position).map((i) => i.messageId);
    const scInputs: WorldView['server']['inputs'] = {};
    for (const i of sc.inputs) {
      scInputs[i.messageId] = {
        state: i.state,
        holder: i.holder,
        handoff: i.handoff,
        received: i.received,
        hasBody: i.hasBody,
        attachments: i.attachments,
        waits: i.waits,
        sourceKind: i.sourceKind,
        launches: i.launches.map((l) => l.mode),
        freshStarts: i.launches.filter((l) => l.mode === 'new').length,
      };
      spawnedFreshStarts[i.messageId] = (spawnedFreshStarts[i.messageId] ?? 0) + scInputs[i.messageId].freshStarts;
    }
    spawned[convId] = {
      writer: sc.writer,
      ledger: [...sc.ledger],
      inputs: scInputs,
      inputOrder: scOrder,
      run: sc.run === null ? null : { messageId: sc.run.messageId, phase: sc.run.phase },
      goal: sc.goal,
      paused: sc.paused,
    };
    if (sc.writer.at !== 'none') spawnedLedgers.push([...sc.ledger]);
  }
  const starts: Record<string, number> = {};
  const ids = new Set([
    ...Object.keys(inputs),
    ...Object.keys(spawnedFreshStarts),
    ...DEVICES.flatMap((d) => [
      ...Object.keys(w.devices[d].execs),
      ...Object.values(w.devices[d].extra).flatMap((sl) => Object.keys(sl.execs)),
    ]),
  ]);
  for (const id of ids) {
    starts[id] =
      (inputs[id]?.freshStarts ?? 0) +
      (spawnedFreshStarts[id] ?? 0) +
      DEVICES.reduce(
        (n, d) =>
          n +
          (w.devices[d].execs[id] ?? 0) +
          Object.values(w.devices[d].extra).reduce((en, sl) => en + (sl.execs[id] ?? 0), 0),
        0,
      );
  }
  return {
    answer: w.lastAnswer,
    network: { requests: w.requests.map((r) => ({ from: r.from, kind: r.body.kind })), replies: w.replies.map((r) => ({ to: r.to, kind: r.request.kind })) },
    server: {
      writer: c.writer,
      seq: c.seq,
      contentRevision: c.contentRevision,
      locationRevision: c.locationRevision,
      inputs,
      inputOrder: order,
      lastInput: c.inputs.length === 0 ? null : c.inputs[c.inputs.length - 1].messageId,
      run: c.run === null ? null : { messageId: c.run.messageId, phase: c.run.phase },
      move: c.move === null ? null : { device: c.move.device, stage: c.move.stage, packageVersion: c.move.packageVersion, manifest: c.move.manifest, ledger: c.move.ledger },
      closedMoves: c.closedMoves.map((m) => ({ device: m.device, end: m.end, packageVersion: m.packageVersion })),
      ledger: [...c.ledger],
      goal: c.goal,
      goalTurns: c.goalTurns,
      paused: c.paused,
      spawned,
      spawnedLedgers,
      commands: c.requests.map((r) => r.kind),
      uploads: s.uploads.map((u) => ({ conversation: u.conversation, messageId: u.messageId, used: u.used })),
      otherFiles: s.folder.filter((f) => f.conversation === 'other').map((f) => f.put),
      writing: c.writing,
      restoring: c.restoring && { written: c.restoring.written },
      restored: c.restored,
      awaiting: c.awaiting.map((a) => a.device),
      snapshotsKept: DEVICES.filter((d) => s.snapshots[d] !== null),
    },
    A: deviceView(w.devices.A),
    B: deviceView(w.devices.B),
    starts,
  };
}
