'use strict';

/**
 * What the server has said on the connections of this computer, noted as its answers pass through
 * the main process: the data it holds (`session.hello`), the versions of the conversations read
 * from their first to their last part (`conversations.snapshot`), its answers to the requests of
 * records, and what it recorded of such a request (`commands.result`). `operations.cjs` goes by
 * this, so a window's word about what it has read decides nothing.
 */
const NOTED = new Set(['session.hello', 'conversations.snapshot', 'commands.result']);

const requestKey = (conversationId, requestId) => JSON.stringify([conversationId, requestId]);

function createConnectionReads() {
  /** @type {Map<number, { serverId: string, deviceId: string, dataEpoch?: string, asked: Map<number | string, { method: string, params: any, opId?: string, outdated?: true }>, parts: Map<string, { seq: number, contentRevision: number }>, versions: Map<string, { seq: number, contentRevision: number }> }>} */
  const connections = new Map();
  /** The server data of the last `session.hello`, which stays known once its connection has ended. */
  let last;
  /** The last answer to a request of each record, until the record is gone. */
  const answers = new Map();
  /** The request each record wrote last, the only one whose answer counts. */
  const latest = new Map();
  /** The last `commands.result` about each request. */
  const results = new Map();

  function note(connection, { method, params }, result) {
    const { methods } = require('../../protocol/src/index.ts');
    const answer = methods[method].result.parse(result);
    if (method === 'session.hello') {
      connection.dataEpoch = answer.dataEpoch;
      last = { serverId: connection.serverId, deviceId: connection.deviceId, dataEpoch: answer.dataEpoch };
      return;
    }
    if (method === 'commands.result') {
      if ('now' in answer) results.set(requestKey(params.conversationId, params.requestId), answer);
      return;
    }
    // The server takes the snapshot as it answers the first part, so `now` is its version there.
    const version = params.offset === 0
      ? { seq: answer.now.seq, contentRevision: answer.now.contentRevision } : connection.parts.get(answer.snapshotId);
    if (!version) return;
    if (answer.nextOffset === null) {
      connection.parts.delete(answer.snapshotId);
      connection.versions.set(params.conversationId, version);
    } else connection.parts.set(answer.snapshotId, version);
  }

  return {
    opened(linkId, { serverId, deviceId }) {
      connections.set(linkId, { serverId, deviceId, asked: new Map(), parts: new Map(), versions: new Map() });
    },
    /** Whether the id of a request still waits for its answer, which another request would take under the same id. */
    waits: (linkId, id) => connections.get(linkId)?.asked.has(id) ?? false,
    /** A request about to be written to the connection, for the record `op` when it is one of a record. */
    asked(linkId, message, op) {
      const request = { method: message.method, params: message.params, opId: op?.opId };
      if (op) {
        answers.delete(op.opId);
        latest.set(op.opId, request);
        // What the server had recorded before this request says nothing about its answer, also when it is still on its way.
        const key = requestKey(op.subject, op.params.clientRequestId);
        results.delete(key);
        for (const { asked } of connections.values()) {
          for (const earlier of asked.values()) {
            if (earlier.method === 'commands.result' && requestKey(earlier.params.conversationId, earlier.params.requestId) === key) earlier.outdated = true;
          }
        }
      }
      if ('method' in message && 'id' in message) connections.get(linkId)?.asked.set(message.id, request);
    },
    /** Lines the server sent. */
    received(linkId, lines) {
      const connection = connections.get(linkId);
      for (const line of lines) {
        if (!connection?.asked.size) return;
        const message = JSON.parse(line);
        const request = 'method' in message ? undefined : connection.asked.get(message.id);
        if (!request) continue;
        connection.asked.delete(message.id);
        if (request.outdated) continue;
        if (request.opId !== undefined) {
          if (latest.get(request.opId) === request) answers.set(request.opId, {
            method: request.method,
            ...('result' in message ? { result: message.result } : { refusal: { code: message.error.code, message: message.error.message } }),
          });
        } else if ('result' in message && NOTED.has(request.method)) note(connection, request, message.result);
      }
    },
    ended(linkId) {
      connections.delete(linkId);
    },
    dataEpoch: linkId => connections.get(linkId)?.dataEpoch,
    /** The version of the conversation this connection read last. */
    version: (linkId, conversationId) => connections.get(linkId)?.versions.get(conversationId),
    /** The server data this computer has now, as `presentLine` of `src/core/cloud/operations.ts`. */
    present: server => server && {
      serverId: server.serverId, deviceId: server.deviceId,
      ...(last?.serverId === server.serverId && last.deviceId === server.deviceId && { dataEpoch: last.dataEpoch }),
    },
    /** What the server said to the record `op`: its last answer, and what it recorded of the original request. */
    answersTo: op => ({ own: answers.get(op.opId), recorded: results.get(requestKey(op.subject, op.params.clientRequestId)) }),
    /** The record is gone. */
    closed(op) {
      answers.delete(op.opId);
      latest.delete(op.opId);
      results.delete(requestKey(op.subject, op.params.clientRequestId));
    },
  };
}

module.exports = { createConnectionReads };
