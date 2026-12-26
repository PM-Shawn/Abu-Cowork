'use strict';

/**
 * The records of `src/core/cloud/operations.ts` in the transfer database (`uploadRecords.cjs`),
 * and the one way their requests reach the server: the record is saved as sent, then the request
 * is written. Each step is one transaction, and names the version of the record its caller read.
 */
const { createHash, randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');

const TABLES = `
  CREATE TABLE IF NOT EXISTS operations (
    position INTEGER PRIMARY KEY, op_id TEXT NOT NULL UNIQUE, body TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS operation_packages (
    op_id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, content TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS local_offers (op_id TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT;
`;

/** As the values are once written as JSON: a field without a value is no field. */
const plain = value => JSON.parse(JSON.stringify(value));

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {() => number} now
 * @param {Pick<ReturnType<typeof import('./uploadRecords.cjs').createUploadRecords>, 'get' | 'put' | 'remove' | 'setFolder'>} files
 *   the records of the files that go with these, in the same database
 * @param inputs the messages a move to the cloud takes along (`movingInputs` there)
 */
function createOperations(db, now, files, inputs) {
  const rules = require('../../src/core/cloud/operations.ts');
  const { inputDigestSource, packageDigestSource } = require('../../protocol/src/index.ts');
  /** Which window works on a record. A lease ends with its window, and with the application. */
  const leases = new Map();

  const list = () => db.prepare('SELECT body FROM operations ORDER BY position').all().map(row => rules.operation.parse(JSON.parse(row.body)));

  function transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } finally {
      if (db.isTransaction) db.exec('ROLLBACK');
    }
  }

  function save(op) {
    const record = rules.operation.parse(plain(op));
    db.prepare('UPDATE operations SET body = ? WHERE op_id = ?').run(JSON.stringify(record), record.opId);
    return record;
  }

  function open(values, causeOpId) {
    for (const value of values) {
      const all = list();
      const op = rules.openedOperation(value, (all.at(-1)?.position ?? 0) + 1, randomUUID());
      rules.checkTarget(all, op);
      const record = rules.operation.parse(plain({ ...op, causeOpId }));
      db.prepare('INSERT INTO operations (position, op_id, body) VALUES (?, ?, ?)').run(record.position, record.opId, JSON.stringify(record));
    }
  }

  const offers = () => db.prepare('SELECT body FROM local_offers ORDER BY rowid').all().map(row => rules.localOffer.parse(JSON.parse(row.body)));

  function keepOffer(value) {
    const offer = rules.localOffer.parse(plain(value));
    db.prepare('INSERT INTO local_offers (op_id, body) VALUES (?, ?)').run(offer.opId, JSON.stringify(offer));
  }

  function saveOffer(value) {
    const offer = rules.localOffer.parse(plain(value));
    db.prepare('UPDATE local_offers SET body = ? WHERE op_id = ?').run(JSON.stringify(offer), offer.opId);
    return offer;
  }

  const acceptedOffers = localId => offers().filter(({ accepted, task }) => accepted && task.conversationId === localId);
  const offerAgain = ({ accepted: _taken, ...offer }) => { saveOffer(offer); };

  /** The message of `op` as the server records it. */
  function inputOf(op) {
    const { record, message: content, messageId } = op.params;
    if (record) return record;
    const { firstMessageFiles } = require('../../src/core/cloud/attachments.ts');
    const { uploadScans } = require('../../src/core/cloud/uploadRecords.ts');
    const kept = files.get('upload', rules.filesKey(op));
    const sent = kept ? uploadScans(kept).flatMap(scan => scan.files) : [];
    // An upload brings the folder of the task as well; into a cloud folder go the files of the message alone.
    const own = op.upload?.key !== undefined ? firstMessageFiles(sent)
      : sent.map(file => ({ ...file, name: file.path.slice(file.path.lastIndexOf('/') + 1) })).sort((a, b) => (a.name < b.name ? -1 : 1));
    const attachments = own.map(({ name, size, sha256 }) => ({ name, size, sha256 }));
    return {
      conversationId: op.subject, messageId, origin: [], source: 'user', hidden: false,
      ...(op.params.goal && { goalId: op.params.goal.goalId }),
      digest: createHash('sha256').update(inputDigestSource(content, attachments)).digest('hex'),
      body: { content, timestamp: op.local.timestamp }, attachments, fact: 'never',
    };
  }

  /** Lets the server drop what `op` uploaded; the next upload of `op` waits for the answer. */
  const release = op => open([rules.releaseOf(op, randomUUID())], op.opId);

  /** One step of a record: `next` gives the record after it, or undefined when it takes none now. */
  function step({ opId, version }, next) {
    return transaction(() => {
      const all = list();
      const op = all.find(record => record.opId === opId);
      if (op?.version !== version) return { done: false, record: op ?? null };
      const record = next(op, all);
      return record ? { done: true, record: save(record) } : { done: false, record: op };
    });
  }

  const digest = content => createHash('sha256').update(packageDigestSource(content)).digest('hex');

  const actions = {
    'operations.list': () => list(),
    'operations.get': ({ opId }) => list().find(op => op.opId === opId) ?? null,
    'operations.open': ({ operations }) => transaction(() => {
      open(operations);
      return list().filter(op => operations.some(({ opId }) => opId === op.opId));
    }),
    'operations.lease': ({ opId }, sender) => {
      const holder = leases.get(opId);
      if (holder && holder !== sender && !holder.isDestroyed()) return false;
      if (!list().some(op => op.opId === opId)) return false;
      leases.set(opId, sender);
      return true;
    },
    // A record being taken back goes by the answer of its revoke, whatever arrives for its own request.
    // What this computer did with a move that was completed all the same is kept in either case.
    'operations.advance': ({ change, ...at }) => step(at, (op, all) => (
      rules.revokeOf(all, op) && change.event !== 'filesInstalled' ? undefined : rules.changedOperation(op, change))),
    'operations.uploadBegun': ({ uploadId, ...at }) => step(at, op => rules.begunUpload(op, uploadId)),
    'operations.newUpload': at => step(at, (op, all) => {
      if (rules.revokeOf(all, op)) return undefined;
      if (op.upload?.key !== undefined && op.publishedAt !== undefined) release(op);
      const next = rules.renewedUpload(op, randomUUID());
      const kept = files.get('upload', rules.filesKey(op));
      if (kept) {
        // The same files again, under requests the server has not seen.
        files.remove('upload', kept.clientRequestId);
        files.put({ ...kept, clientRequestId: rules.filesKey(next), uploadId: null, putRequestIds: {}, confirmed: [], commitRequestId: randomUUID() });
      }
      return next;
    }),
    'operations.packed': ({ params, package: value, ...at }) => step(at, (op, all) => {
      if (rules.revokeOf(all, op)) return undefined;
      const { record, content } = rules.packedOperation(op, params, value);
      const sha256 = digest(content);
      if (sha256 !== record.params.packageSha256.toLowerCase()) throw new Error('The package differs from its digest');
      db.prepare('INSERT INTO operation_packages (op_id, sha256, content) VALUES (?, ?, ?)').run(op.opId, sha256, JSON.stringify(content));
      inputs.take(op, (content.inputs?.records ?? []).map(({ messageId }) => messageId));
      return record;
    }),
    'operations.received': ({ package: content, ...at }) => step(at, (op, all) => {
      if (rules.revokeOf(all, op)) return undefined;
      const record = rules.receivedOperation(op, content);
      db.prepare('INSERT OR REPLACE INTO operation_packages (op_id, sha256, content) VALUES (?, ?, ?)')
        .run(op.opId, digest(content), JSON.stringify(content));
      return record;
    }),
    'operations.package': ({ opId }) => {
      const row = db.prepare('SELECT sha256, content FROM operation_packages WHERE op_id = ?').get(opId);
      if (!row) return null;
      const content = JSON.parse(row.content);
      if (digest(content) !== row.sha256) throw new Error('The saved package differs from its digest');
      return content;
    },
    'operations.files': ({ opId }) => {
      const op = list().find(record => record.opId === opId);
      return op?.upload ? files.get('upload', rules.filesKey(op)) : null;
    },
    'operations.offers': () => offers(),
    'operations.closeOffer': ({ opId }) => db.prepare('DELETE FROM local_offers WHERE op_id = ?').run(opId).changes > 0,
    'operations.keepOffer': ({ offer }) => { keepOffer(offer); },
    'operations.editOffer': ({ opId, messageId, draft }) => transaction(() => {
      const all = offers();
      const offer = all.find(item => item.opId === opId);
      if (!offer) return null;
      const { conversationId } = offer.task;
      if (draft && draft.task.conversationId !== conversationId) throw new Error('The draft is of another conversation');
      for (const { editing, ...other } of all) if (editing && other.opId !== opId && other.task.conversationId === conversationId) saveOffer(other);
      if (draft) keepOffer(draft);
      return saveOffer({ ...offer, messageId, aside: true, editing: true });
    }),
    'operations.saveOffer': ({ opId, task }) => transaction(() => {
      const offer = offers().find(item => item.opId === opId);
      if (!offer) return false;
      if (task.conversationId !== offer.task.conversationId) throw new Error('The message is of another conversation');
      saveOffer({ ...offer, task: { ...task, record: offer.task.record } });
      return true;
    }),
    'operations.withdraw': ({ opId }) => transaction(() => {
      const op = list().find(record => record.opId === opId);
      if (!op) return false;
      if (op.kind !== 'deleteConversation' && op.kind !== 'reclaim') throw new Error(`A record of ${op.kind} ends with an answer`);
      if (op.state !== 'prepared') return false;
      leases.delete(opId);
      return db.prepare('DELETE FROM operations WHERE op_id = ?').run(opId).changes > 0;
    }),
    'operations.shown': ({ localConversationId, ...copy }) => transaction(() => {
      const accepted = acceptedOffers(localConversationId).map(offer => ({ offer, after: rules.acceptedAfter(offer, copy) }));
      const ending = after => accepted.filter(item => item.after === after).map(({ offer }) => offer);
      for (const offer of ending('offered')) offerAgain(offer);
      for (const { opId } of ending('shown')) db.prepare('DELETE FROM local_offers WHERE op_id = ?').run(opId);
      return { over: ending('shown'), offered: ending('offered').length > 0 };
    }),
    'operations.keepAside': ({ localConversationId, drafts }) => transaction(() => {
      for (const offer of inputs.keptToOffers(localConversationId, drafts)) keepOffer(offer);
      for (const offer of acceptedOffers(localConversationId)) offerAgain(offer);
      return null;
    }),
    'operations.forget': ({ localConversationId }) => transaction(() => {
      for (const { opId, task } of offers()) {
        if (task.conversationId === localConversationId) db.prepare('DELETE FROM local_offers WHERE op_id = ?').run(opId);
      }
      inputs.forget(localConversationId);
      return null;
    }),
    'operations.finish': ({ opId, version, open: following, offer, accepted, drafts }) => transaction(() => {
      const all = list();
      const op = all.find(record => record.opId === opId);
      const end = op?.version === version ? rules.endedWith(all, op) : undefined;
      if (!end) return { done: false, record: op ?? null };
      if (offer || accepted) {
        const message = end.ended.find(record => record.local);
        if (!message) throw new Error('No message ends with the record');
        const revoke = message === op ? undefined : op;
        const taken = rules.messageTaken(message, revoke);
        if (accepted && !taken) throw new Error('The server did not take the message');
        keepOffer(taken ? rules.takenOffer(message, revoke, inputOf(message), !accepted) : rules.offerOf(message));
      }
      const move = end.ended.find(record => record.kind === 'toCloud');
      if (move && rules.handedOver(move, move === op ? undefined : op)) {
        if (drafts) for (const draft of inputs.toOffers(move.opId, drafts)) keepOffer(draft);
        else inputs.given(move.opId);
      } else if (drafts) throw new Error('The server did not take these messages');
      else if (move) inputs.giveBack(move.opId, rules.mayHaveTaken(move, move === op ? undefined : op));
      for (const record of end.ended) {
        db.prepare('DELETE FROM operations WHERE op_id = ?').run(record.opId);
        db.prepare('DELETE FROM operation_packages WHERE op_id = ?').run(record.opId);
        const kept = files.get('upload', rules.filesKey(record));
        // The results of the task may come back into the folder it was sent from.
        if (kept?.scan && rules.taskIsThere(record, record === op ? undefined : op)) {
          files.setFolder(record.line.serverId, record.subject, kept.scan.root, kept.scan.identity);
        }
        if (kept) files.remove('upload', kept.clientRequestId);
        leases.delete(record.opId);
      }
      for (const record of end.left) release(record);
      if (following) open(following);
      return { done: true, record: null };
    }),
  };

  return {
    /** Keeps a message for the person to decide about, inside the transaction of the caller. */
    keepOffer,

    /**
     * Opens `operations` together with the files the first of them sends. `replaces` names the
     * offer whose message goes out again; one that is gone was answered already, and nothing opens.
     */
    openWithFiles(operations, upload, replaces) {
      const request = rules.operationRequests['operations.open'].parse({ operations });
      return transaction(() => {
        if (replaces !== undefined && !actions['operations.closeOffer']({ opId: replaces })) throw new Error('The message was decided about already');
        open(request.operations);
        if (upload) files.put(upload);
        return list().filter(op => request.operations.some(({ opId }) => opId === op.opId));
      });
    },

    dispatch(action, request, sender) {
      if (!Object.hasOwn(actions, action)) throw new Error('Cloud: unsupported action');
      return actions[action](rules.operationRequests[action].parse(request), sender);
    },

    /**
     * Saves the record as sent when `message` is a request it may write to this connection now.
     * `server` and `reads` tell which data the connection reaches. The caller writes the request
     * only on `sent`, at once.
     */
    markSent({ opId, version, linkId }, message, { sender, server, reads }) {
      return transaction(() => {
        const all = list();
        const op = all.find(record => record.opId === opId);
        const not = reason => ({ sent: false, record: op ?? null, reason });
        if (!op || op.version !== version) return not('changed');
        if (leases.get(opId) !== sender) return not('notHeld');
        const dataEpoch = reads.dataEpoch(linkId);
        if (dataEpoch !== message.dataEpoch || !rules.sameLine(op.line, { serverId: server.serverId, deviceId: server.deviceId, dataEpoch })) {
          return not('otherLine');
        }
        if (rules.nextOperation(all, op.subject)?.opId !== opId) return not('notNext');
        const event = rules.requestEvent(all, op, message.method);
        if (!event) return not('notAllowed');
        const { sent, kept } = rules.comparable(op, message.method, message.params);
        if (!isDeepStrictEqual(plain(sent), plain(kept))) return not('otherRequest');
        // What the person took back is what this connection showed; an answer lost since is asked for again as it was.
        if (op.kind === 'reclaim' && op.askedAt === undefined && !isDeepStrictEqual(reads.version(linkId, op.subject), op.params.version)) {
          return not('notRead');
        }
        if (event === 'ask' && op.kind === 'toCloud') inputs.asked(opId);
        return { sent: true, record: save(rules.writtenOperation(op, event, now())) };
      });
    },
  };
}

module.exports = { createOperations, TABLES };
