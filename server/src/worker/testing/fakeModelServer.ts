import { createServer } from 'node:http';

// An OpenAI-compatible model on the loopback interface. Each request is
// answered by the test with text or with tool calls, streamed as SSE.

export interface ModelCall {
  messages: Array<{
    role: string;
    content: unknown;
    tool_call_id?: string;
    tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
  }>;
  tools?: Array<{ function: { name: string; description?: string } }>;
}

export type ModelAnswer = string | { calls: Array<{ id: string; name: string; input: unknown }> };

export interface FakeModel {
  baseUrl: string;
  /** An address outside the model API for web requests; each GET to it is recorded in `pages`. */
  pageUrl: string;
  calls: ModelCall[];
  pages: string[];
  close(): Promise<void>;
}

export async function startFakeModel(answer: (call: ModelCall, index: number) => ModelAnswer): Promise<FakeModel> {
  const calls: ModelCall[] = [];
  const pages: string[] = [];
  const server = createServer(async (request, response) => {
    if (request.method === 'GET' && request.url?.startsWith('/page')) {
      pages.push(request.url);
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('PAGE_BODY_MARKER');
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
    const result = answer(call, calls.length - 1);
    const frame = (delta: unknown, finish: string | null) => `data: ${JSON.stringify({
      id: `completion-${calls.length}`, object: 'chat.completion.chunk', created: 0, model: 'test-model',
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
    const delta = typeof result === 'string' ? { content: result } : {
      tool_calls: result.calls.map((item, index) => ({
        index, id: item.id, type: 'function', function: { name: item.name, arguments: JSON.stringify(item.input) },
      })),
    };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(frame(delta, null) + frame({}, typeof result === 'string' ? 'stop' : 'tool_calls') + 'data: [DONE]\n\n');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    pageUrl: `http://127.0.0.1:${port}/page`,
    calls,
    pages,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
