import { existsSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { RpcErrorCode } from '@abu/protocol';
import { projectLedger, STREAM_SNAPSHOT_FILENAME } from '@/core/session/ledgerReader';
import type { Message, ToolCall, ToolCallForContext } from '@/types';
import type { ExecutionStepSnapshot } from '@/types/execution';
import { unsavedInput } from '../daemon/startFile';
import { isReservedEnvironmentId } from '../env/driver';
import { listDevices, removeDevices, renameDevice, type Device } from '../store/devices';
import type { Store } from '../store/store';
import type { GateClient } from './gate';
import { enqueueGateOperation } from './gateOperations';
import { RpcFailure } from './rpcFailure';
import { CloseCode, type MethodContext, type MethodRouter, type SessionRegistry } from './session';
import type { TransferRegistry } from './transfers';

/** A tool result above this size is sent as its first `TOOL_RESULT_PREVIEW_BYTES` (tech plan §8.3). */
export const TOOL_RESULT_INLINE_LIMIT = 64 * 1024;
export const TOOL_RESULT_PREVIEW_BYTES = 4 * 1024;
const LEDGER_FILENAME = 'messages.jsonl';

export interface CoreMethodDeps {
  store: Store;
  registry: SessionRegistry;
  transfers: TransferRegistry;
  gate: () => GateClient | undefined;
  /** What the devices have a part in is settled in the transaction that removes them. */
  leaveDevices?: (deviceIds: readonly string[]) => void;
}

function deviceItem(device: Device) {
  return {
    deviceId: device.deviceId,
    name: device.name,
    type: device.type,
    ...(device.model === null ? {} : { model: device.model }),
    pairedAt: device.pairedAt,
    lastSeenAt: device.lastSeenAt,
    rollbackAtPairing: device.rollbackAtPairing,
  };
}

/** Removes devices: the gate stops relaying for them and their connections close at once. */
export function removePairedDevices(deps: CoreMethodDeps, deviceIds: string[], keepOpen?: MethodContext['session']): Device[] {
  const gate = deps.gate();
  const removed = deps.store.transaction(() => {
    deps.leaveDevices?.(deviceIds);
    const devices = removeDevices(deps.store, deviceIds);
    if (gate) for (const device of devices) enqueueGateOperation(deps.store, device, 'remove', gate);
    return devices;
  });
  for (const device of removed) {
    deps.transfers.revoke(device.deviceId);
    deps.registry.closeDevice(device.deviceId, CloseCode.removed, 'device removed', keepOpen);
    if (device.deviceId === keepOpen?.device.deviceId) keepOpen.beginRemoval();
  }
  return removed;
}

/** The asking session ends once its reply is delivered; the device's other sessions close now. */
function endOwnSessions(deps: CoreMethodDeps, context: MethodContext, reason: string): void {
  context.session.end(CloseCode.removed, reason);
  deps.registry.closeDevice(context.device.deviceId, CloseCode.removed, reason);
}

function conversationDir(store: Store, id: string): string {
  if (isReservedEnvironmentId(id)) throw new RpcFailure(RpcErrorCode.invalidParams, 'Invalid conversation id');
  const row = store.db.prepare('SELECT id FROM conversations WHERE id = ? AND deleted_at IS NULL').get(id);
  if (!row) throw new RpcFailure(RpcErrorCode.notFound, 'Conversation not found');
  const root = join(store.dataDir, 'conversations');
  const dir = resolve(root, id);
  if (relative(root, dir).split(sep)[0] === '..' || dir === root) throw new RpcFailure(RpcErrorCode.invalidParams, 'Invalid conversation id');
  return dir;
}

function readMessages(store: Store, id: string): { dir: string; messages: Message[] } {
  const dir = conversationDir(store, id);
  const ledgerPath = join(dir, LEDGER_FILENAME);
  const snapshotPath = join(dir, STREAM_SNAPSHOT_FILENAME);
  const ledgerText = existsSync(ledgerPath) ? readFileSync(ledgerPath, 'utf8') : '';
  const snapshotText = existsSync(snapshotPath) ? readFileSync(snapshotPath, 'utf8') : null;
  return { dir, messages: projectLedger({ ledgerText, snapshotText }).messages };
}

function utf8Prefix(text: string, bytes: number): string {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= bytes) return text;
  // Cut on a character boundary: drop continuation bytes at the cut.
  let end = bytes;
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end--;
  return buffer.subarray(0, end).toString('utf8');
}

function wireToolCall(call: ToolCallForContext | ToolCall) {
  const { resultContent: _content, fullResultRef: _ref, ...rest } = call;
  if ('isExecuting' in rest) delete rest.isExecuting;
  if (call.result === undefined || Buffer.byteLength(call.result, 'utf8') <= TOOL_RESULT_INLINE_LIMIT) return rest;
  return { ...rest, result: utf8Prefix(call.result, TOOL_RESULT_PREVIEW_BYTES), truncated: true as const };
}

function wireStep(step: ExecutionStepSnapshot): ExecutionStepSnapshot {
  return {
    ...step,
    ...(step.childSteps && { childSteps: step.childSteps.map(wireStep) }),
    ...(step.detailBlocks && { detailBlocks: step.detailBlocks.map(block =>
      block.content && Buffer.byteLength(block.content) > TOOL_RESULT_INLINE_LIMIT
        ? { ...block, content: utf8Prefix(block.content, TOOL_RESULT_PREVIEW_BYTES), truncated: true }
        : block) }),
  };
}

function wireMessage(message: Message) {
  const { toolCalls, toolCallsForContext, executionSteps, isStreaming: _streaming, ...rest } = message;
  return { ...rest, ...(toolCalls && { toolCalls: toolCalls.map(wireToolCall) }),
    ...(executionSteps && { executionSteps: executionSteps.map(wireStep) }),
    ...(toolCallsForContext && { toolCallsForContext: toolCallsForContext.map(wireToolCall) }) };
}

function fullToolResult(dir: string, call: ToolCall | ToolCallForContext): Uint8Array {
  const ref = call.fullResultRef;
  if (ref && !ref.missing && !ref.legacy) {
    const path = resolve(dir, ref.relPath);
    if (relative(dir, path).split(sep)[0] === '..') throw new Error('Tool result reference leaves the conversation folder');
    return readFileSync(path);
  }
  if (call.result === undefined) throw new RpcFailure(RpcErrorCode.notFound, 'This tool call has no result');
  return Buffer.from(call.result, 'utf8');
}

export function registerCoreMethods(router: MethodRouter, deps: CoreMethodDeps): void {
  router.register('devices.list', () => ({ items: listDevices(deps.store).map(deviceItem) }));

  router.register('devices.rename', ({ deviceId, name }) => {
    renameDevice(deps.store, deviceId, name);
    return { ok: true };
  });

  router.register('devices.remove', ({ deviceId }, context) => {
    if (!listDevices(deps.store).some((device) => device.deviceId === deviceId)) {
      throw new RpcFailure(RpcErrorCode.notFound, 'Device not found');
    }
    const self = deviceId === context.device.deviceId;
    removePairedDevices(deps, [deviceId], self ? context.session : undefined);
    if (self) context.afterReply(() => endOwnSessions(deps, context, 'device removed'));
    return { ok: true };
  });

  router.register('devices.removeOthers', (_params, context) => {
    const others = listDevices(deps.store).filter((device) => device.deviceId !== context.device.deviceId);
    removePairedDevices(deps, others.map((device) => device.deviceId));
    return { ok: true };
  });

  router.register('devices.signOut', (_params, context) => {
    removePairedDevices(deps, [context.device.deviceId], context.session);
    context.afterReply(() => endOwnSessions(deps, context, 'signed out'));
    return { ok: true };
  });

  router.register('conversations.watch', ({ id }, { session }) => {
    conversationDir(deps.store, id);
    return session.watch(id);
  });
  router.register('conversations.unwatch', (_params, { session }) => {
    session.unwatch();
    return { ok: true };
  });

  router.register('conversations.read', ({ id, fromLine, beforeLine, limit }) => {
    const { messages } = readMessages(deps.store, id);
    const input = unsavedInput(deps.store, id, messages);
    if (input) messages.push(input);
    const total = messages.length;
    let first: number;
    let end: number;
    if (fromLine !== undefined) {
      first = Math.min(fromLine, total);
      end = Math.min(first + limit, total);
    } else {
      end = Math.min(beforeLine ?? total, total);
      first = Math.max(0, end - limit);
    }
    if (first === end) first = beforeLine ?? first;
    return {
      lines: messages.slice(first, end).map(wireMessage) as never,
      firstLine: first,
      lastLine: Math.max(first, end) - 1,
      totalLines: total,
    };
  });

  router.register('conversations.readToolResult', ({ id, toolUseId }, context) => {
    const { dir, messages } = readMessages(deps.store, id);
    const matches = messages.flatMap((message) => [...message.toolCalls ?? [], ...message.toolCallsForContext ?? []])
      .filter(candidate => candidate.id === toolUseId);
    const call = matches.find(candidate => candidate.fullResultRef && !candidate.fullResultRef.legacy && !candidate.fullResultRef.missing)
      ?? matches.find(candidate => candidate.result !== undefined);
    if (!call) throw new RpcFailure(RpcErrorCode.notFound, 'Tool call not found');
    const bytes = fullToolResult(dir, call);
    const transferId = deps.transfers.offerDownload(context.device.deviceId, 'toolResult', async () => bytes);
    return { transferId, kind: 'toolResult', offset: 0 };
  });
}
