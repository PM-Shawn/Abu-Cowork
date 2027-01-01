import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import type { ToolExecutionMetadata } from '@/types';
import type { DaemonChannel } from '../daemonChannel';

// The catalog reaches its browser tools through the MCP client. The test configuration points that
// import at a stub, so this file names the SDK's own module.
vi.mock('@modelcontextprotocol/sdk/client/index.js', () => import('../../../../node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js'));

import { createNodeBrowserCatalog, type AuthorizedBrowserCall, type NodeBrowserBackend } from './nodeBrowserCatalog';
import type { BrowserOperationMetadata } from './nodeBrowserOperation';
import { BrowserHandoffRequired } from './browserTakeover';

// The daemon double keeps operations the way the daemon does between two workers of one run; the
// catalog, its MCP server and the browser tools run as they do in the worker.

interface StoredOperation { opId: string; inputDigest: string; argumentsDigest: string; result?: unknown; isError?: boolean }

function daemon(operations: Map<string, StoredOperation>, requests: string[] = []): Pick<DaemonChannel, 'request'> {
  return {
    request: (async (method: string, params: Record<string, unknown>) => {
      requests.push(method);
      if (method === 'ops.begin') {
        const stored = operations.get(String(params.toolUseId));
        if (stored && stored.inputDigest !== params.inputDigest) throw new Error('This tool use was recorded with another input');
        if (stored) throw new Error('Nobody has said whether this operation took effect');
        const opId = `op-${operations.size + 1}`;
        operations.set(String(params.toolUseId), { opId, inputDigest: String(params.inputDigest), argumentsDigest: String(params.argumentsDigest) });
        return { kind: 'execute', opId };
      }
      if (method === 'ops.lookup') {
        const stored = operations.get(String(params.toolUseId));
        if (!stored || !('result' in stored) || stored.argumentsDigest !== params.argumentsDigest) return null;
        return { result: stored.result, ...(stored.isError !== undefined ? { isError: stored.isError } : {}) };
      }
      if (method === 'ops.complete') {
        const stored = [...operations.values()].find(operation => operation.opId === params.opId);
        if (!stored) throw new Error('Unknown operation');
        stored.result = params.result;
        if (typeof params.isError === 'boolean') stored.isError = params.isError;
        return { ok: true };
      }
      throw new Error(`Unexpected request: ${method}`);
    }) as unknown as DaemonChannel['request'],
  };
}

const authorized = async (): Promise<AuthorizedBrowserCall> => ({
  approvedConfig: {}, approved: true,
  browserAuthorization: { unattended: true, expectedOrigin: 'https://shop.test' },
  browserOperation: { actionId: randomUUID(), environmentId: 'env' },
  uploadBytes: new Map(), report() {},
});

/** A worker's catalog over a page whose answers `send` gives. */
async function worker(options: {
  operations: Map<string, StoredOperation>;
  send: NodeBrowserBackend['send'];
  authorize?: (name: string, input: Record<string, unknown>) => Promise<AuthorizedBrowserCall | string>;
  requests?: string[];
}) {
  const send = vi.fn(options.send);
  const catalog = await createNodeBrowserCatalog({
    runId: 'run', conversationId: 'conversation', signal: new AbortController().signal, environmentId: 'env',
    backend: { isConnected: () => true, getConnectionError: () => 'The task browser disconnected', send },
    queryWorkerSource: '', daemon: daemon(options.operations, options.requests), authorize: options.authorize ?? authorized,
    notifyFailure(error) { throw error; },
  });
  return { catalog, send };
}

function reporting() {
  const reported: ToolExecutionMetadata[] = [];
  return { reported, context: (toolCallId: string) => ({ toolCallId, reportMetadata: (metadata: ToolExecutionMetadata) => { reported.push(metadata); } }) };
}

const click = { tabId: 1, locator: '{"css":"#pay"}' };
const clicked = async () => ({ success: true, data: 'Clicked.' });

describe('the worker protocol fixtures of an operation', () => {
  it('are the requests a worker sends for a browser operation and its result', async () => {
    const fixture = async (name: string) => (JSON.parse(await readFile(
      new URL(`../../../../protocol/fixtures/v1/worker/${name}.json`, import.meta.url), 'utf8')) as { params: Record<string, unknown> }).params;
    const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
    const catalog = await createNodeBrowserCatalog({
      runId: 'run', conversationId: 'conversation', signal: new AbortController().signal, environmentId: 'env',
      backend: { isConnected: () => true, getConnectionError: () => 'The task browser disconnected',
        send: async () => ({ success: true, data: { tabId: 2, closed: true } }) },
      queryWorkerSource: '',
      daemon: { request: (async (method: string, params: Record<string, unknown>) => {
        sent.push({ method, params });
        return method === 'ops.lookup' ? null : method === 'ops.begin' ? { kind: 'execute', opId: 'op-1' } : { ok: true };
      }) as unknown as DaemonChannel['request'] },
      authorize: async () => {
        const call = await authorized();
        return { ...call, browserAuthorization: { ...call.browserAuthorization, expectedOrigin: 'https://example.com' } };
      },
      notifyFailure(error) { throw error; },
    });
    await catalog.execute('abu-browser__close_tab', { tabId: 2 }, reporting().context('tool-3'));
    await catalog.close();
    expect(sent).toEqual([
      { method: 'ops.lookup', params: await fixture('ops.lookup.request') },
      { method: 'ops.begin', params: await fixture('ops.begin.request') },
      { method: 'ops.complete', params: await fixture('ops.complete.request') },
    ]);
  });
});

describe('browser tool status across a resumed run', () => {
  it.each([
    ['a refused click', { success: false, error: 'The page changed before the action was sent; the action did not run.' },
      'Error: The page changed before the action was sent; the action did not run.', true],
    ['a click that ran', { success: true, data: 'Clicked.' }, 'Clicked.', false],
  ] as const)('hands a worker that resumes after %s the stored result with its status, without sending the click again', async (_case, reply, text, isError) => {
    const operations = new Map<string, StoredOperation>();
    const first = await worker({ operations, send: async () => reply });
    const before = reporting();
    await expect(first.catalog.execute('abu-browser__click', click, before.context('click-1'))).resolves.toBe(text);
    expect(before.reported).toContainEqual({ resultIsError: isError });
    expect(first.send).toHaveBeenCalledOnce();
    await first.catalog.close();

    // The first worker ended after the daemon stored the result and before the run saved it.
    const second = await worker({ operations, send: async () => reply });
    const after = reporting();
    await expect(second.catalog.execute('abu-browser__click', click, after.context('click-1'))).resolves.toBe(text);
    expect(after.reported).toEqual([{ resultIsError: isError }]);
    expect(second.send).not.toHaveBeenCalled();
    await second.catalog.close();
  });

  it('hands back the stored result though the page of the click is gone, and only for the same arguments', async () => {
    const operations = new Map<string, StoredOperation>();
    const first = await worker({ operations, send: clicked });
    await first.catalog.execute('abu-browser__click', click, reporting().context('click-1'));
    await first.catalog.close();

    const gone = vi.fn(async () => { throw new Error('The tab is closed'); });
    const second = await worker({ operations, send: clicked, authorize: gone });
    await expect(second.catalog.execute('abu-browser__click', click, reporting().context('click-1'))).resolves.toBe('Clicked.');
    expect(gone).not.toHaveBeenCalled();
    for (const [input, id] of [[{ ...click, tabId: 2 }, 'click-1'], [click, 'click-2']] as const) {
      await expect(second.catalog.execute('abu-browser__click', input, reporting().context(id))).rejects.toThrow('The tab is closed');
    }
    expect(second.send).not.toHaveBeenCalled();
    expect([...operations.keys()]).toEqual(['click-1']);
    await second.catalog.close();
  });

  it.each([['Error: invalid field', true], ['Clicked.', false]] as const)(
    'gives a stored result that carries no status (%s) one status for every reader', async (text, isError) => {
      const operations = new Map<string, StoredOperation>();
      const first = await worker({ operations, send: clicked });
      await first.catalog.execute('abu-browser__click', click, reporting().context('click-1'));
      await first.catalog.close();
      // A record that holds the text alone.
      const stored = operations.get('click-1')!;
      stored.result = text;
      delete stored.isError;

      const second = await worker({ operations, send: clicked });
      const after = reporting();
      await expect(second.catalog.execute('abu-browser__click', click, after.context('click-1'))).resolves.toBe(text);
      expect(after.reported).toEqual([{ resultIsError: isError }]);
      await second.catalog.close();
    });
});

describe('a batch the person took over', () => {
  it('gives the run and the browser record of the operation one status when steps never ran', async () => {
    const operations = new Map<string, StoredOperation>();
    const published: BrowserOperationMetadata[] = [];
    const authorize = async (): Promise<AuthorizedBrowserCall> => ({ ...await authorized(), report: metadata => { published.push(metadata); } });
    const { catalog } = await worker({ operations, authorize, send: async (action, payload) => {
      if (action === 'get_tabs') return { success: true, data: { windows: [{ tabs: [{ tabId: 1, url: 'https://shop.test/form' }] }] } };
      // The page asks for a sign-in after the first field; the person completes it.
      if (payload.value === 'example') {
        throw new BrowserHandoffRequired(async () => ({ success: true, message: 'The person completed the browser step.', stepCompleted: false }));
      }
      return { success: true, data: { success: true, message: 'Filled' } };
    } });
    const { reported, context } = reporting();
    const steps = JSON.stringify([
      { action: 'fill', locator: { css: '#user' }, value: 'alice' },
      { action: 'fill', locator: { css: '#code' }, value: 'example' },
      { action: 'click', locator: { css: '#go' } },
    ]);
    const result = JSON.parse(String(await catalog.execute('abu-browser__batch', { tabId: 1, steps }, context('form-1'))));
    expect(result).toMatchObject({ stopped: 'handoff', remainingSteps: 2, message: 'The person completed the browser step.' });
    expect(reported.filter(metadata => metadata.resultIsError !== undefined)).toEqual([{ resultIsError: true }]);
    await catalog.close();
    const last = published.at(-1);
    expect(last?.browserOutcome?.success).toBe(false);
    expect(last?.browserOperation).toMatchObject({ state: 'terminal', success: false });
    expect(operations.get('form-1')).toMatchObject({ isError: true });
  });
});

describe('browser tool arguments', () => {
  it.each([
    ['a click with no locator', 'abu-browser__click', { tabId: 1 }],
    ['a click whose locator names nothing', 'abu-browser__click', { tabId: 1, locator: '{}' }],
    ['a download click with no control to press', 'abu-browser__download', { tabId: 1, action: 'click' }],
    ['a batch with a step the tool does not have', 'abu-browser__batch', { tabId: 1, steps: '[{"action":"navigate","url":"https://example.com"}]' }],
    ['an upload of more files than the tool attaches', 'abu-browser__upload_file', { tabId: 1, target: '{"css":"input[type=file]"}',
      files: Array.from({ length: 11 }, (_, index) => ({ path: `/workspace/a${String(index + 1).padStart(2, '0')}.txt` })) }],
  ] as const)('refuses %s before the call is authorized or recorded as an operation', async (_case, name, input) => {
    const operations = new Map<string, StoredOperation>();
    const requests: string[] = [];
    const authorize = vi.fn(authorized);
    const { catalog, send } = await worker({ operations, requests, authorize, send: clicked });
    const { reported, context } = reporting();
    const result = await catalog.execute(name, input, context('call-1'));
    expect(result).toMatch(new RegExp(`^Error: Invalid arguments for ${name}: `));
    expect(reported).toEqual([{ resultIsError: true }]);
    expect(requests).toEqual([]);
    expect(authorize).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    await catalog.close();
  });

  it('authorizes and runs a call with its arguments as the tool converts them', async () => {
    const operations = new Map<string, StoredOperation>();
    const authorize = vi.fn(authorized);
    const { catalog, send } = await worker({ operations, authorize, send: async () => ({ success: true, data: { tabId: 1, closed: true } }) });
    const { reported, context } = reporting();
    // A tab number written as text is the number the tool takes it for.
    await expect(catalog.execute('abu-browser__close_tab', { tabId: '1' }, context('close-1'))).resolves.toContain('"closed": true');
    // The approval is named by the call as the model wrote it.
    expect(authorize).toHaveBeenCalledWith('abu-browser__close_tab', { tabId: 1 }, expect.anything(), { tabId: '1' });
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][1]).toMatchObject({ tabId: 1 });
    expect(reported).toContainEqual({ resultIsError: false });
    await catalog.close();
  });

  it('accepts an upload whose arguments the tool takes, with the files the authorization names', async () => {
    const operations = new Map<string, StoredOperation>();
    const file = { path: '/workspace/report.xlsx', name: 'report.xlsx', size: 5, mtimeMs: 1_757_000_000_123, ino: '4242', dev: '66' };
    const authorize = async (): Promise<AuthorizedBrowserCall> => {
      const call = await authorized();
      return { ...call, browserAuthorization: { ...call.browserAuthorization, approvedUploadFiles: [file] }, uploadBytes: new Map([[file.path, new Uint8Array(5)]]) };
    };
    const { catalog, send } = await worker({ operations, authorize, send: async () => ({ success: true, data: { success: true, message: 'Attached 1 file(s) to the input: report.xlsx' } }) });
    const { reported, context } = reporting();
    const result = await catalog.execute('abu-browser__upload_file',
      { tabId: 1, target: '{"css":"input[type=file]"}', files: [{ path: file.path }] }, context('upload-1'));
    expect(String(result)).toContain('Attached 1 file(s)');
    expect(send).toHaveBeenCalledOnce();
    expect(reported).toContainEqual({ resultIsError: false });
    await catalog.close();
  });
});
