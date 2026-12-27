import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { format } from 'node:util';
import type { SettingsState } from '@/stores/settingsStore';
import { cancelStopAtStepBoundary, requestStopAtStepBoundary } from '@/core/agent/agentLoop';
import { setSkillNamePolicy } from '@/core/skill/skillNamePolicy';
import type { GoalState } from '@/core/goal/goalTypes';
import type { PermissionMode } from '@/core/permissions/permissionMode';
import type { SupportedLocale } from '@/i18n/types';
import {
  parseDaemonNotification, parseWorkerParams, parseWorkerResult, workerInboundMessage, WORKER_ERROR_CODES, WORKER_EXIT_CODES,
  type WorkerStartParams,
} from '@abu/protocol/worker';
import { decodeRpcLine, flushAndExit, writeLine, RpcError } from '../../../sidecar/src/protocol';
import { createSettingsMirror } from '../../../sidecar/src/settingsMirrorInstance';
import { createDaemonChannel } from './daemonChannel';
import { createExpertStops } from './expertStops';
import { workerOutput } from './workerOutput';
import { createNodeSecretRedactor } from './hosts/nodeSecretRedactor';
import { WorkerOutput } from './hosts/liveOutput';
import { ENV_WORKSPACE } from './hosts/envFiles';
import { runWorkerAttempt, type WorkerOutcome } from './hosts/workerRuntimeHost';
import { takePermissionMode, takeTaskSettings } from './taskSettings';
import { createBrowserTakeover } from './hosts/browserTakeover';
import { signInBrowser, signInFailureText } from './hosts/browserSignIn';

// One worker process runs one attempt of one run. stdout carries protocol
// lines only; every diagnostic goes to stderr with model credentials removed.
const redactor = createNodeSecretRedactor();
const diagnostics = console.error.bind(console);
/** This worker runs no task: it opens a sign-in page for the person (`worker.browser.signIn`). */
let signingIn = false;
// A sign-in worker writes the kind of its failure and nothing else: what the browser's code writes for a task (the
// origin of a window it closed, of a dialog or of a download) names the site the person signs in to.
const log = (...args: unknown[]): void => {
  if (!signingIn) diagnostics(redactor.text(format(...args)));
};
console.error = log;
console.log = log;
console.info = log;
console.debug = log;
console.warn = log;

// The person's own server carries no organization policy, so every skill name is usable.
setSkillNamePolicy(() => true);

function requiredDirectory(name: string): string {
  const value = process.env[name];
  if (!value || !path.isAbsolute(value)) throw new Error(`${name} must name an absolute directory`);
  return value;
}

const dataDir = requiredDirectory('ABU_DATA_DIR');
const homeDir = path.join(dataDir, 'home');
const directories = {
  appDataDir: dataDir,
  homeDir,
  memoryDir: path.join(homeDir, '.abu', 'memory'),
  tempDir: path.join(dataDir, 'tmp'),
  resourceDir: requiredDirectory('ABU_RESOURCE_DIR'),
  workspaceDir: ENV_WORKSPACE,
};

const lifetime = new AbortController();
const settings = createSettingsMirror();
const goalListeners = new Set<(goal: GoalState | null) => void>();
let latestGoalUpdate: { goalState: GoalState | null } | undefined;
let current: SettingsState | undefined;
let locale: SupportedLocale | undefined;
let start: WorkerStartParams | undefined;
let expertStops = createExpertStops();
let permissionMode: PermissionMode | undefined;
let output: WorkerOutput | undefined;
let settled = false;
let terminating = false;
let handoffRequested = false;
let execution: Promise<void> | undefined;
let inbound = Promise.resolve();

function write(message: unknown): void {
  if (terminating) return;
  writeLine(workerOutput(message, redactor));
}

function terminateProtocol(error: unknown): void {
  if (terminating) return;
  terminating = true;
  // A sign-in worker names the type of the failure: what a failure says can quote the address it was asked to open.
  if (signingIn) diagnostics(`[worker] protocol failure: ${error instanceof Error ? error.name : 'invalid worker message'}`);
  else log('[worker] protocol failure', error instanceof Error ? error.message : 'Invalid worker message');
  lifetime.abort(error);
  flushAndExit(WORKER_EXIT_CODES.protocolFailure);
}

const daemon = createDaemonChannel({ write, fatal: terminateProtocol });
const browserTakeover = createBrowserTakeover(daemon, lifetime.signal);

function applySettings(revision: number, partial: Record<string, unknown>): void {
  const merged = { safety: { enableContentGuard: true, bypass: [] }, ...(current ?? {}), ...takeTaskSettings(partial) } as SettingsState;
  // The task environment is the isolation boundary; desktop isolation and
  // computer control do not apply inside a worker.
  const next: SettingsState = {
    ...merged, sandboxEnabled: false, networkIsolationEnabled: false, computerUseEnabled: false, allowSkillCommands: false,
  };
  if (!Array.isArray(next.providers)) throw new RpcError(-32602, 'Settings must carry the model providers');
  if (!settings.apply(next, revision)) throw new RpcError(-32602, 'Settings revision must increase');
  redactor.add(next.providers.map(provider => provider.apiKey));
  current = next;
  if (!locale) {
    if (next.language !== 'zh-CN' && next.language !== 'en-US') throw new RpcError(-32602, 'Settings must name the language zh-CN or en-US');
    locale = next.language;
  }
}

async function settle(outcome: WorkerOutcome): Promise<void> {
  await daemon.request('run.settled', {
    ...(outcome.generatedTitle && { generatedTitle: outcome.generatedTitle }),
    ...(outcome.proposal && { proposal: outcome.proposal }),
    ...(outcome.compaction && { compaction: outcome.compaction }),
    stopReason: outcome.stopReason, roundsUsed: outcome.roundsUsed, ...(outcome.error ? { error: redactor.text(outcome.error) } : {}),
  });
  settled = true;
  await daemon.idle();
}

async function execute(params: WorkerStartParams, output: WorkerOutput): Promise<void> {
  await fs.mkdir(directories.tempDir, { recursive: true });
  const outcome = await runWorkerAttempt({
    start: params, output, settings, locale: locale!, directories, daemon, redactor, signal: lifetime.signal, log,
    handoffRequested: () => handoffRequested, permissionMode: () => permissionMode!, browserTakeover, expertStops,
    onGoalUpdate: (listener) => {
      goalListeners.add(listener);
      if (latestGoalUpdate) listener(latestGoalUpdate.goalState);
      return () => { goalListeners.delete(listener); };
    },
  }).then(undefined, (error: unknown): WorkerOutcome => {
    log('[worker] run failed', error);
    return { stopReason: 'error', roundsUsed: 0, error: error instanceof Error ? error.message : String(error) };
  });
  output.flush();
  await settle(outcome);
}

async function dispatch(method: string, raw: unknown): Promise<unknown> {
  const parsed = parseWorkerParams(method, raw);
  const params = parsed as Record<string, unknown>;
  switch (method) {
    case 'worker.settings':
      applySettings(params.revision as number, params.settings as Record<string, unknown>);
      // `worker.start` names the conversation's permission mode; settings that come after it can change that mode.
      if (start) permissionMode = takePermissionMode(params.settings as Record<string, unknown>) ?? permissionMode;
      return { ok: true };
    case 'worker.start': {
      if (start || signingIn) throw new RpcError(-32602, 'This worker already accepted its work');
      if (!current) throw new RpcError(-32602, 'Settings must arrive before the run starts');
      start = params as unknown as WorkerStartParams;
      permissionMode = start.permissionMode;
      expertStops = createExpertStops(start.stoppedExperts);
      output = new WorkerOutput(start.conversationId, start.runId, event => daemon.notify('run.output', event));
      execution = execute(start, output).then(undefined, (error: unknown) => log('[worker] run could not settle', error));
      void execution.then(() => {
        if (!terminating) flushAndExit(settled ? WORKER_EXIT_CODES.settled : WORKER_EXIT_CODES.failed);
      });
      return { ok: true };
    }
    case 'worker.watch':
      if (!output) throw new RpcError(-32602, 'No active attempt');
      return { output: output.watch(params.watching as boolean) };
    case 'worker.stopAtStepBoundary':
    case 'worker.cancelStopAtStepBoundary':
      if (!start || params.runId !== start.runId) throw new RpcError(-32602, 'Request belongs to another run');
      handoffRequested = method === 'worker.stopAtStepBoundary';
      if (handoffRequested) requestStopAtStepBoundary(start.conversationId);
      else cancelStopAtStepBoundary(start.conversationId);
      return { ok: true };
    case 'worker.abort':
      if (!start || params.runId !== start.runId) throw new RpcError(-32602, 'Request belongs to another run');
      lifetime.abort(new Error('The run was stopped'));
      return { ok: true };
    case 'worker.stopExpert':
      if (!start || params.runId !== start.runId) throw new RpcError(-32602, 'Request belongs to another run');
      expertStops.stop(params.expert as string);
      return { ok: true };
    case 'worker.browser.open': return browserTakeover.open(parsed as Parameters<typeof browserTakeover.open>[0]);
    case 'worker.browser.serve': return browserTakeover.serve(parsed as Parameters<typeof browserTakeover.serve>[0]);
    case 'worker.browser.input': return browserTakeover.input(parsed as Parameters<typeof browserTakeover.input>[0]);
    case 'worker.browser.snapshot': return browserTakeover.snapshot(parsed as Parameters<typeof browserTakeover.snapshot>[0]);
    case 'worker.browser.close': return browserTakeover.close(parsed as Parameters<typeof browserTakeover.close>[0]);
    case 'worker.browser.signIn': {
      if (start || signingIn) throw new RpcError(-32602, 'This worker already accepted its work');
      if (!current) throw new RpcError(-32602, 'Settings must arrive before the sign-in starts');
      signingIn = true;
      await signInBrowser({
        daemon, signal: lifetime.signal, takeover: browserTakeover,
        config: () => settings.reader.getSnapshot().browserPermissionConfigV2,
        sessionId: params.sessionId as string, url: params.url as string,
      }).then(undefined, (error: unknown) => {
        // Only the kind of failure is written: any other error can quote an address or a page.
        diagnostics(`[worker] sign-in failed: ${signInFailureText(error)}`);
        throw error;
      });
      return { ok: true };
    }
    default:
      throw new RpcError(-32601, `Method not found: ${method}`);
  }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', raw => {
  inbound = inbound.then(async () => {
    if (terminating) return;
    const message = workerInboundMessage.parse(decodeRpcLine(raw));
    if ('method' in message) {
      if (Buffer.byteLength(raw) > 16 * 1024 * 1024) throw new RpcError(-32600, 'Request exceeds the size limit');
      if (!('id' in message)) {
        const params = parseDaemonNotification(message.method, message.params) as { runId: string; goalState: GoalState | null };
        if (!start || params.runId !== start.runId) throw new RpcError(-32602, 'Notification belongs to another run');
        latestGoalUpdate = { goalState: params.goalState };
        for (const listener of goalListeners) listener(params.goalState);
        return;
      }
      if (message.method.startsWith('worker.browser.')) {
        // Browser commands await CDP replies and frames travel in the opposite direction.
        void dispatch(message.method, message.params).then(result => {
          const parsed = parseWorkerResult(message.method, result);
          if (!terminating) writeLine({ jsonrpc: '2.0', id: message.id, result: parsed });
        }, (error: unknown) => {
          const signIn = message.method === 'worker.browser.signIn';
          // An `RpcError` is worded here; any other error may quote the page or what the person typed.
          if (error instanceof RpcError && !signIn) {
            write({ jsonrpc: '2.0', id: message.id, error: { code: error.code, message: error.message } });
            return;
          }
          // A failed sign-in is answered with its kind (`SIGN_IN_FAILURES`), which the server writes to its log.
          write({ jsonrpc: '2.0', id: message.id, error: { code: WORKER_ERROR_CODES.requestDenied,
            message: signIn && signingIn ? signInFailureText(error)
              : 'The browser handoff command could not be completed' } });
        }).then(undefined, terminateProtocol);
        return;
      }
      const result = parseWorkerResult(message.method, await dispatch(message.method, message.params));
      write({ jsonrpc: '2.0', id: message.id, result });
    } else daemon.receive(message);
  }).then(undefined, terminateProtocol);
});

input.on('close', () => {
  void inbound.then(async () => {
    if (terminating) return;
    daemon.close();
    lifetime.abort(new Error('The daemon closed the worker input'));
    await execution;
    if (!start && !terminating) flushAndExit(WORKER_EXIT_CODES.settled);
  });
});
process.on('SIGTERM', () => { lifetime.abort(new Error('The worker received SIGTERM')); input.close(); });
