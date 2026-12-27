import { randomUUID } from 'node:crypto';
import { daemonMethods, WORKER_ERROR_CODES, type DeviceToolDefinition } from '@abu/protocol/worker';
import { methods, RpcErrorCode } from '@abu/protocol';
import type { z } from 'zod';
import { mcpServerToolSpec } from '@/core/tools/definitions/mcpServerToolSpec';
import { teamToolSpec } from '@/core/tools/definitions/teamToolSpec';
import { getI18n } from '@/i18n';
import type { SessionRegistry } from '../link/session';
import type { Store } from '../store/store';
import type { EventLog } from '../link/events';
import { RpcFailure } from '../link/rpcFailure';
import { externalInputDigest } from '../worker/externalOps';
import { resolveDeviceToolName } from './connectors';
import { WorkerRequestFailure } from './workerProcess';

export function builtinDeviceTools(store: Store, id: string, sessions?: SessionRegistry): DeviceToolDefinition[] {
  let owner = store.db.prepare(`SELECT devices.id,devices.name FROM conversations JOIN devices ON devices.id=conversations.origin_device_id
    WHERE conversations.id=? AND devices.type='desktop'`).get(id);
  if (!owner) {
    const recent = store.db.prepare(`SELECT id,name FROM devices WHERE type='desktop' AND removed_at IS NULL
      AND last_seen_at IS NOT NULL ORDER BY last_seen_at DESC, paired_at DESC, rowid DESC`).all();
    const online = new Set(sessions?.sessions().filter(session => session.hasCurrentPresence()).map(session => session.device.deviceId));
    owner = recent.find(device => online.has(String(device.id))) ?? recent[0];
  }
  if (!owner) return [];
  const deviceId = String(owner.id);
  const deviceName = String(owner.name);
  const result: DeviceToolDefinition[] = [{ deviceId, location: 'device', name: 'read_device_file',
    description: `Read a file on ${deviceName} outside the task workspace. Maximum size 50 MiB.`,
    inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'Absolute path on the computer' },
      offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1 } }, required: ['path'] } }];
  const computer = store.db.prepare('SELECT value FROM settings WHERE key=?').get('computer-tool:' + deviceId);
  if (computer) {
    const definition = methods['session.presence'].params.shape.computerTool.unwrap().parse(JSON.parse(String(computer.value)));
    result.push({ deviceId, location: 'device', name: 'computer', description: definition.description + ' (' + deviceName + ')',
      inputSchema: definition.inputSchema, externalEffect: 'perCall' });
  }
  // Teams and tool servers are kept on the computer, which carries these out and asks for the person's yes there.
  for (const spec of [teamToolSpec, mcpServerToolSpec]) {
    result.push({ deviceId, location: 'device', name: spec.name, description: `${spec.description} (${deviceName})`,
      inputSchema: spec.inputSchema as unknown as DeviceToolDefinition['inputSchema'], externalEffect: 'perCall' });
  }
  return result;
}

const builtinNames: ReadonlySet<string> = new Set(['read_device_file', 'computer', teamToolSpec.name, mcpServerToolSpec.name]);

/** The name the computer knows a tool by; undefined for a tool it does not offer. */
function nameOnDevice(store: Store, deviceId: string, tool: string): string | undefined {
  return builtinNames.has(tool) ? tool : resolveDeviceToolName(store, deviceId, tool);
}

export function lookupDeviceApproval(store: Store, runId: string, toolUseId: string, device: { deviceId: string; tool: string; argsSha256: string }) {
  const tool = nameOnDevice(store, device.deviceId, device.tool);
  if (!tool) throw new Error('Unknown device tool');
  const row = store.db.prepare(`SELECT state,detail FROM approvals WHERE run_id=? AND tool_use_id=?
    AND json_extract(detail,'$.deviceId')=? AND json_extract(detail,'$.toolName')=? ORDER BY rowid DESC LIMIT 1`)
    .get(runId, toolUseId, device.deviceId, tool);
  if (!row || JSON.parse(String(row.detail)).argsSha256 !== device.argsSha256) return null;
  if (row.state === 'allowed') return { decision: 'allow' as const };
  if (row.state === 'denied') return { decision: 'deny' as const };
  return null;
}

export function publishDeviceStepDenied(store: Store, events: EventLog, approvalId: string) {
  const row = store.db.prepare(`SELECT conversation_id,run_id,tool_use_id,detail FROM approvals
    WHERE id=? AND state='denied' AND json_extract(detail,'$.kind')='approval'
    AND json_extract(detail,'$.deviceId') IS NOT NULL AND json_extract(detail,'$.argsSha256') IS NOT NULL`).get(approvalId);
  if (!row) return;
  const { toolName, deviceId, argsSha256 } = JSON.parse(String(row.detail));
  const conversationId = String(row.conversation_id);
  events.publishEvent('localStep.denied', conversationId, {
    conversationId, runId: String(row.run_id), toolUseId: String(row.tool_use_id), toolName, deviceId, argsSha256,
  });
}

type DeviceReply = z.output<typeof methods['localStep.run']['result']>;
function deviceResult(name: string, result: Extract<DeviceReply, { result: unknown }>['result']) {
  if (Array.isArray(result)) return [{ type: 'text', text: name }, ...result];
  return `[${name}] ${typeof result === 'string' ? result : JSON.stringify(result)}`;
}

export async function invokeLocalStep(store: Store, sessions: SessionRegistry, conversationId: string, raw: unknown, runId?: string, onLate?: () => void) {
  const params = daemonMethods['localStep.invoke'].params.parse(raw);
  const { toolUseId, argsSha256, deviceId } = params;
  if (externalInputDigest(params.input) !== argsSha256) throw new Error('Device tool input digest mismatch');
  if (params.tool === 'computer') return { deferred: true as const };
  const tool = nameOnDevice(store, deviceId, params.tool);
  if (!tool) throw new Error('Unknown device tool');
  const decision = runId && lookupDeviceApproval(store, runId, toolUseId, params)?.decision;
  if (decision === 'deny') return { result: getI18n().commandConfirm.userCancelled };
  const session = sessions.remoteSession(deviceId);
  if (!session) return { deferred: true as const };
  const operation = runId && store.db.prepare("SELECT id, revision FROM external_ops WHERE run_id=? AND tool_use_id=? AND input_digest=? AND state='started'")
    .get(runId, toolUseId, argsSha256);
  const result = await session.requestDevice('localStep.run', {
    clientRequestId: randomUUID(), stepId: runId ? JSON.stringify([runId, toolUseId]) : toolUseId, conversationId, deviceId, tool, input: params.input,
    runId, toolUseId, argsSha256, reason: params.reason, ...(operation && { attempt: Number(operation.revision) }), ...(decision === 'allow' && params.approved?.toolUseId === toolUseId &&
      params.approved.argsSha256 === argsSha256 ? { approved: { toolUseId, argsSha256 } } : {}),
  }, operation ? reply => {
    if (reply instanceof Error || 'deferred' in reply) {
      // A deferred reply can also follow revoked consent after execution. Only a definitive receipt releases the wait.
      store.db.prepare(`UPDATE external_ops SET result=? WHERE id=? AND
        ((state='started' AND revision=?) OR (state='uncertain' AND revision=?))`)
        .run(JSON.stringify(reply instanceof Error ? { error: reply.message } : reply), operation.id, operation.revision, Number(operation.revision) + 1);
      return;
    }
    const completed = 'result' in reply;
    const changed = store.db.prepare(`UPDATE external_ops SET state=?,resolution=?,result=?,completed_at=?,revision=revision+1
      WHERE id=? AND ((state='started' AND revision=?) OR (state='uncertain' AND revision=?))`)
      .run(completed ? 'completed' : 'resolved', completed ? null : 'retry', completed ? JSON.stringify(deviceResult(session.device.name, reply.result)) : null,
        store.now(), operation.id, operation.revision, Number(operation.revision) + 1);
    if (changed.changes) onLate?.();
  } : undefined).then(undefined, (error: unknown) => {
    if (!(error instanceof RpcFailure)) throw error;
    // The computer says whether the step may have run. Any other refusal of it means that nothing took effect.
    throw new WorkerRequestFailure(
      error.code === RpcErrorCode.outcomeUnknown ? WORKER_ERROR_CODES.outcomeUnknown : WORKER_ERROR_CODES.requestDenied, error.message);
  });
  if (!('result' in result)) return result;
  return { result: deviceResult(session.device.name, result.result) };
}
