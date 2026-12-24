'use strict';

/**
 * What the server has said on each open connection, noted as its answers pass through the main
 * process: the data it holds (`session.hello`) and the versions of the conversations read from
 * their first to their last part (`conversations.snapshot`). `operations.cjs` goes by this, so a
 * window's word about what it has read decides nothing.
 */
const NOTED = new Set(['session.hello', 'conversations.snapshot']);

function createConnectionReads() {
  /** @type {Map<number, { dataEpoch?: string, asked: Map<number | string, { method: string, params: any }>, parts: Map<string, { seq: number, contentRevision: number }>, versions: Map<string, { seq: number, contentRevision: number }> }>} */
  const connections = new Map();

  function note(connection, { method, params }, result) {
    const { methods } = require('../../protocol/src/index.ts');
    const answer = methods[method].result.parse(result);
    if (method === 'session.hello') {
      connection.dataEpoch = answer.dataEpoch;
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
    opened(linkId) {
      connections.set(linkId, { asked: new Map(), parts: new Map(), versions: new Map() });
    },
    /** A request about to be written to the connection. */
    asked(linkId, message) {
      if ('method' in message && 'id' in message && NOTED.has(message.method)) {
        connections.get(linkId)?.asked.set(message.id, { method: message.method, params: message.params });
      }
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
        if ('result' in message) note(connection, request, message.result);
      }
    },
    ended(linkId) {
      connections.delete(linkId);
    },
    dataEpoch: linkId => connections.get(linkId)?.dataEpoch,
    /** The version of the conversation this connection read last. */
    version: (linkId, conversationId) => connections.get(linkId)?.versions.get(conversationId),
  };
}

module.exports = { createConnectionReads };
