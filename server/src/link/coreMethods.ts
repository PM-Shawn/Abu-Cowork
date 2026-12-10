import { existsSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { RpcErrorCode } from '@abu/protocol';
import { projectLedger, STREAM_SNAPSHOT_FILENAME } from '@/core/session/ledgerReader';
import type { Message, ToolCall } from '@/types';
import { listDevices, removeDevices, renameDevice, type Device } from '../store/devices';
import type { Store } from '../store/store';
import type { GateClient } from './gate';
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
}

function deviceItem(device: Device) {
  return {
    deviceId: device.deviceId,
    name: device.name,
    type: device.type,
    ...(device.model === null ? {} : { model: device.model }),
    pairedAt: device.pairedAt,
    lastSeenAt: device.lastSeenAt,
  };
}

/** Removes devices: the gate stops relaying for them and their connections close at once. */
export async function removePairedDevices(deps: CoreMethodDeps, deviceIds: string[], keepOpen?: string): Promise<Device[]> {
  const removed = removeDevices(deps.store, deviceIds);
  for (const device of removed) {
    if (device.deviceId !== keepOpen) deps.registry.closeDevice(device.deviceId, CloseCode.removed, 'device removed');
  }
  const gate = deps.gate();
  for (const device of removed) await gate?.removeDevice(device.publicKey);
  return removed;
}

/** The asking session ends once its reply is delivered; the device's other sessions close now. */
function endOwnSessions(deps: CoreMethodDeps, context: MethodContext, reason: string): void {
  context.session.end(CloseCode.removed, reason);
  deps.registry.closeDevice(context.device.deviceId, CloseCode.removed, reason);
}

function conversationDir(store: Store, id: string): string {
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

function wireToolCall(call: ToolCall) {
  const { isExecuting: _executing, resultContent: _content, fullResultRef: _ref, ...rest } = call;
  if (call.result === undefined || Buffer.byteLength(call.result, 'utf8') <= TOOL_RESULT_INLINE_LIMIT) return rest;
  return { ...rest, result: utf8Prefix(call.result, TOOL_RESULT_PREVIEW_BYTES), truncated: true as const };
}

function wireMessage(message: Message) {
  const { toolCalls, isStreaming: _streaming, ...rest } = message;
  return { ...rest, ...(toolCalls === undefined ? {} : { toolCalls: toolCalls.map(wireToolCall) }) };
}

function fullToolResult(dir: string, call: ToolCall): Uint8Array {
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

  router.register('devices.remove', async ({ deviceId }, context) => {
    if (!listDevices(deps.store).some((device) => device.deviceId === deviceId)) {
      throw new RpcFailure(RpcErrorCode.notFound, 'Device not found');
    }
    const self = deviceId === context.device.deviceId;
    await removePairedDevices(deps, [deviceId], self ? deviceId : undefined);
    if (self) context.afterReply(() => endOwnSessions(deps, context, 'device removed'));
    return { ok: true };
  });

  router.register('devices.removeOthers', async (_params, context) => {
    const others = listDevices(deps.store).filter((device) => device.deviceId !== context.device.deviceId);
    await removePairedDevices(deps, others.map((device) => device.deviceId));
    return { ok: true };
  });

  router.register('devices.signOut', async (_params, context) => {
    await removePairedDevices(deps, [context.device.deviceId], context.device.deviceId);
    context.afterReply(() => endOwnSessions(deps, context, 'signed out'));
    return { ok: true };
  });

  router.register('conversations.read', ({ id, fromLine, beforeLine, limit }) => {
    const { messages } = readMessages(deps.store, id);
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
    return {
      lines: messages.slice(first, end).map(wireMessage) as never,
      firstLine: first,
      lastLine: end,
      totalLines: total,
    };
  });

  router.register('conversations.readToolResult', ({ id, toolUseId }, context) => {
    const { dir, messages } = readMessages(deps.store, id);
    const call = messages.flatMap((message) => message.toolCalls ?? []).find((candidate) => candidate.id === toolUseId);
    if (!call) throw new RpcFailure(RpcErrorCode.notFound, 'Tool call not found');
    const bytes = fullToolResult(dir, call);
    const transferId = deps.transfers.offerDownload(context.device.deviceId, 'toolResult', async () => bytes);
    return { transferId, kind: 'toolResult', offset: 0 };
  });
}
