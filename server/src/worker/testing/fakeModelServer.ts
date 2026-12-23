import { createServer } from 'node:http';

// An OpenAI-compatible model on the loopback interface. Each request is
// answered by the test with text or with tool calls, streamed as SSE.

export interface ModelCall {
  model?: string;
  messages: Array<{
    role: string;
    content: unknown;
    tool_call_id?: string;
    tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
  }>;
  tools?: Array<{ function: { name: string; description?: string } }>;
}

/** Every tool a request offers: those it carries in full, and those its system prompt names for tool_search. */
export function offeredTools(call: ModelCall): string[] {
  const system = call.messages.filter(message => message.role === 'system').map(({ content }) => (typeof content === 'string'
    ? content : (content as Array<{ text?: string }>).map(part => part.text ?? '').join('\n'))).join('\n');
  const listed = /## 延迟加载工具\n.*\n((?:- \S+ — .*(?:\n|$))+)/u.exec(system)?.[1] ?? '';
  return [...(call.tools ?? []).map(tool => tool.function.name), ...[...listed.matchAll(/^- (\S+) — /gmu)].map(match => match[1])];
}

/** Text, tool calls (with the input tokens the provider counted), or an HTTP error status the provider answers with. */
export type ModelAnswer = string | { calls: Array<{ id: string; name: string; input: unknown }>; inputTokens?: number }
  | { status: number; message?: string };

export interface FakeModel {
  baseUrl: string;
  /** An address outside the model API for web requests; each GET to it is recorded in `pages`. */
  pageUrl: string;
  calls: ModelCall[];
  /** The `authorization` header of each model request, in the order of `calls`. */
  authorizations: Array<string | undefined>;
  pages: string[];
  close(): Promise<void>;
}

/**
 * `answer` may hold a request open by returning a promise that the test settles later;
 * `page` does the same for a web request and gives its body; `null` drops the
 * connection without an answer.
 */
export async function startFakeModel(
  answer: (call: ModelCall, index: number) => ModelAnswer | Promise<ModelAnswer>,
  page: (url: string) => string | null | Promise<string | null> = () => 'PAGE_BODY_MARKER',
): Promise<FakeModel> {
  const calls: ModelCall[] = [];
  const authorizations: Array<string | undefined> = [];
  const pages: string[] = [];
  const server = createServer(async (request, response) => {
    if (request.method === 'GET' && request.url?.startsWith('/page')) {
      pages.push(request.url);
      const body = await page(request.url);
      if (body === null) {
        request.socket.destroy();
        return;
      }
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end(body);
      return;
    }
    if (request.method !== 'POST') {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'Endpoint unavailable' } }));
      return;
    }
    let body = '';
    for await (const chunk of request) body += String(chunk);
    const call = JSON.parse(body) as ModelCall;
    calls.push(call);
    authorizations.push(request.headers.authorization);
    const result = await answer(call, calls.length - 1);
    if (typeof result === 'object' && 'status' in result) {
      response.writeHead(result.status, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: result.message ?? `Test provider error ${result.status}`, type: 'invalid_request_error' } }));
      return;
    }
    const frame = (delta: unknown, finish: string | null) => `data: ${JSON.stringify({
      id: `completion-${calls.length}`, object: 'chat.completion.chunk', created: 0, model: 'test-model',
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
    const delta = typeof result === 'string' ? { content: result } : {
      tool_calls: result.calls.map((item, index) => ({
        index, id: item.id, type: 'function', function: { name: item.name, arguments: JSON.stringify(item.input) },
      })),
    };
    const usage = typeof result === 'object' && result.inputTokens !== undefined ? `data: ${JSON.stringify({
      id: `completion-${calls.length}`, object: 'chat.completion.chunk', created: 0, model: 'test-model', choices: [],
      usage: { prompt_tokens: result.inputTokens, completion_tokens: 10, total_tokens: result.inputTokens + 10 },
    })}\n\n` : '';
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(frame(delta, null) + frame({}, typeof result === 'string' ? 'stop' : 'tool_calls') + usage + 'data: [DONE]\n\n');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    pageUrl: `http://127.0.0.1:${port}/page`,
    calls,
    authorizations,
    pages,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
