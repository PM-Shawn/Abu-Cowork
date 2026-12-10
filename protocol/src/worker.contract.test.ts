import { describe, expect, it } from 'vitest';
import {
  daemonMethods, parseWorkerNotification, parseWorkerParams, parseWorkerResult, workerMethods, workerNotifications,
} from './worker.ts';
import { ProtocolError } from './errors.ts';

const fixtures = import.meta.glob<string>('../fixtures/v1/worker/*.json', {
  eager: true, query: '?raw', import: 'default',
});

function split(file: string): { name: string; direction: string } {
  const filename = file.slice(file.lastIndexOf('/') + 1, -'.json'.length);
  return { name: filename.slice(0, filename.lastIndexOf('.')), direction: filename.slice(filename.lastIndexOf('.') + 1) };
}

describe('worker protocol fixtures', () => {
  it.each(Object.entries(fixtures))('validates %s', (file, source) => {
    const { name, direction } = split(file);
    const message = JSON.parse(source) as { jsonrpc: string; method?: string; params?: unknown; result?: unknown };
    expect(message.jsonrpc).toBe('2.0');
    if (direction === 'request') {
      expect(message.method).toBe(name);
      expect(parseWorkerParams(name, message.params)).toEqual(message.params);
    } else if (direction === 'response') {
      expect(parseWorkerResult(name, message.result)).toEqual(message.result);
    } else if (direction === 'notification') {
      expect(message.method).toBe(name);
      expect(parseWorkerNotification(name, message.params)).toEqual(message.params);
    } else {
      throw new Error(`Unexpected fixture: ${file}`);
    }
  });

  it('covers every worker method and notification', () => {
    const names = new Set(Object.keys(fixtures).map((file) => {
      const { name, direction } = split(file);
      return `${name}.${direction}`;
    }));
    const expected = [
      ...Object.keys({ ...workerMethods, ...daemonMethods }).flatMap((name) => [`${name}.request`, `${name}.response`]),
      ...Object.keys(workerNotifications).map((name) => `${name}.notification`),
    ];
    expect(expected.filter((name) => !names.has(name))).toEqual([]);
  });
});

describe('worker protocol rules', () => {
  const start = {
    runId: 'run-1', conversationId: 'conv-1', history: { source: 'ledger', ledgerWatermark: 0 },
    permissionMode: 'standard', model: { providerId: 'p', modelId: 'm' }, envId: 'env-1', deviceTools: [],
  };

  it('requires the opening message for a new run and not for a resumed one', () => {
    expect(() => parseWorkerParams('worker.start', { ...start, mode: 'new' })).toThrow(ProtocolError);
    expect(parseWorkerParams('worker.start', { ...start, mode: 'resume' })).toMatchObject({ mode: 'resume', hidden: false });
  });

  it('rejects unknown methods and unexpected fields', () => {
    expect(() => parseWorkerParams('worker.unknown', {})).toThrow(ProtocolError);
    expect(() => parseWorkerParams('state.save', { expectedRevision: 1, state: {}, extra: true })).toThrow(ProtocolError);
    expect(() => parseWorkerParams('env.file', { op: 'chmod', path: { root: 'workspace', path: 'a' } })).toThrow(ProtocolError);
  });

  it('accepts a local step result or a deferral and nothing else', () => {
    expect(parseWorkerResult('localStep.invoke', { result: 'text' })).toEqual({ result: 'text' });
    expect(parseWorkerResult('localStep.invoke', { deferred: true })).toEqual({ deferred: true });
    expect(() => parseWorkerResult('localStep.invoke', { deferred: false })).toThrow(ProtocolError);
  });
});
