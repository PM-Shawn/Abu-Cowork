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
  CREATE TABLE IF NOT EXISTS saved_copies (conversation_id TEXT PRIMARY KEY, copy_id TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS known_runs (
    root_conversation_id TEXT NOT NULL, root_message_id TEXT NOT NULL, message_id TEXT NOT NULL, ran_in TEXT NOT NULL,
    PRIMARY KEY (root_conversation_id, root_message_id, message_id)
  ) STRICT;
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
  const { inputDigestSource, packageDigestSource, rootOf } = require('../../protocol/src/index.ts');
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

  function add(value, causeOpId) {
    const all = list();
    const op = rules.openedOperation(value, (all.at(-1)?.position ?? 0) + 1, randomUUID());
    rules.checkTarget(all, op);
    const record = rules.operation.parse(plain({ ...op, causeOpId }));
    db.prepare('INSERT INTO operations (position, op_id, body) VALUES (?, ?, ?)').run(record.position, record.opId, JSON.stringify(record));
    return record;
  }

  function open(values, causeOpId) {
    if (values.some(({ kind }) => kind === 'backupSaved')) throw new Error('Only the main process tells of a saved backup');
    for (const value of values) add(value, causeOpId);
  }

  const offers = () => db.prepare('SELECT body FROM local_offers ORDER BY rowid').all().map(row => rules.localOffer.parse(JSON.parse(row.body)));

  /** The record of the message `messageId`, as one that may have run when this computer knows of a run of another one with the same origin. */
  function withKnownRun(record, messageId = record?.messageId) {
    if (record?.fact !== 'never') return record;
    const root = rootOf(record);
    const known = db.prepare(`SELECT message_id, ran_in FROM known_runs
      WHERE root_conversation_id = ? AND root_message_id = ? AND message_id <> ? ORDER BY rowid LIMIT 1`).get(root.conversationId, root.messageId, messageId);
    return known ? rules.heldBy({ root, messageId: known.message_id, ranIn: known.ran_in }, record, messageId) : record;
  }

  /**
   * Notes that a message ran or goes out again at a risk the person knows. Every other message of
   * the same origin that has not begun waits for the person from here on, in the transaction of the
   * caller. One that has not left this computer is taken back; a request on its way goes on as it
   * was sent. Answers whether there were any.
   */
  function noteRun(run) {
    const { root, messageId, ranIn } = run;
    const isNew = db.prepare('INSERT OR IGNORE INTO known_runs (root_conversation_id, root_message_id, message_id, ran_in) VALUES (?, ?, ?, ?)')
      .run(root.conversationId, root.messageId, messageId, ranIn).changes > 0;
    if (!isNew) return false;
    const rows = inputs.hold(run);
    let held = rows.length > 0;
    for (const offer of offers()) {
      const record = offer.accepted ? undefined : rules.heldBy(run, offer.task.record, offer.messageId);
      if (!record) continue;
      saveOffer({ ...offer, task: { ...offer.task, record } });
      held = true;
    }
    const takesBack = (op, revoke) => {
      if (op.askedAt === undefined && !rules.revokeOf(list(), op)) open([revoke], op.opId);
    };
    for (const op of list()) {
      const waiting = rules.heldOperation(op, run);
      if (waiting) {
        save(waiting);
        takesBack(op, rules.revokeFor(op, 'ifNotCommitted', 'return'));
        held = true;
      } else if (op.kind === 'toCloud' && op.state !== 'concluded' && rows.some(({ opId }) => opId === op.opId)) takesBack(op, rules.revokeOfMove(op));
    }
    return held;
  }

  function keepOffer(value) {
    const given = rules.localOffer.parse(plain(value));
    const record = given.accepted ? given.task.record : withKnownRun(given.task.record, given.messageId);
    const offer = record ? { ...given, task: { ...given.task, record } } : given;
    db.prepare('INSERT INTO local_offers (op_id, body) VALUES (?, ?)').run(offer.opId, JSON.stringify(offer));
  }

  function saveOffer(value) {
    const offer = rules.localOffer.parse(plain(value));
    db.prepare('UPDATE local_offers SET body = ? WHERE op_id = ?').run(JSON.stringify(offer), offer.opId);
    return offer;
  }

  const dropOffer = opId => db.prepare('DELETE FROM local_offers WHERE op_id = ?').run(opId).changes > 0;
  const acceptedOffers = localId => offers().filter(({ accepted, task }) => accepted && task.conversationId === localId);
  const offerAgain = ({ accepted: _taken, ...offer }) => { saveOffer({ ...offer, task: { ...offer.task, record: withKnownRun(offer.task.record, offer.messageId) } }); };

  /** Opens records, together with what the person agreed to with them. */
  function begin(operations) {
    open(operations);
    const opened = list().filter(op => operations.some(({ opId }) => opId === op.opId));
    for (const op of opened) {
      // The page showed the message before this computer learnt of the run; it reads it again.
      if (rules.MESSAGE_KINDS.includes(op.kind) && op.params.record && op.params.seenFact === undefined
        && withKnownRun(op.params.record) !== op.params.record) throw new Error('Another message of the same origin has run');
      const run = rules.confirmedRun(op);
      if (run) noteRun(run);
    }
    return opened;
  }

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
    'operations.open': ({ operations }) => transaction(() => begin(operations)),
    'operations.lease': ({ opId }, { sender }) => {
      const holder = leases.get(opId);
      if (holder && holder !== sender && !holder.isDestroyed()) return false;
      if (!list().some(op => op.opId === opId)) return false;
      leases.set(opId, sender);
      return true;
    },
    // A record being taken back goes by the answer of its revoke, whatever arrives for its own request.
    // What this computer did with a move that was completed all the same is kept in either case.
    // What the server said comes from `reads`: the page tells that the record goes on, never with what.
    'operations.advance': ({ change, ...at }, { server, reads }) => step(at, (op, all) => (
      rules.revokeOf(all, op) && change.event !== 'filesInstalled' ? undefined
        : rules.changedOperation(op, change, reads.answersTo(op), reads.present(server)))),
    'operations.uploadBegun': ({ uploadId, ...at }) => step(at, op => rules.begunUpload(op, uploadId)),
    'operations.newUpload': (at, { reads }) => step(at, (op, all) => {
      if (rules.revokeOf(all, op)) return undefined;
      const next = rules.renewedUpload(op, randomUUID(), reads.answersTo(op));
      if (op.upload?.key !== undefined && op.publishedAt !== undefined) release(op);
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
      // A message was held meanwhile: the conversation is packed again as it is now.
      if (!inputs.asPacked(op, content.inputs?.records ?? [])) return undefined;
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
    'operations.closeOffer': ({ opId, startedIn }) => transaction(() => {
      const offer = offers().find(item => item.opId === opId);
      if (!offer) return false;
      dropOffer(opId);
      const { record } = offer.task;
      if (record && startedIn !== undefined) noteRun({ root: rootOf(record), messageId: offer.messageId, ranIn: startedIn });
      return true;
    }),
    'operations.ran': ({ runs }) => transaction(() => runs.map(noteRun).includes(true)),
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
      const { record, missing } = offer.task;
      saveOffer({ ...offer, task: { ...task, record, missing } });
      return true;
    }),
    'operations.withdraw': ({ opId }) => transaction(() => {
      const op = list().find(record => record.opId === opId);
      if (!op) return false;
      const from = { deleteConversation: 'prepared', reclaim: 'prepared', backupSaved: 'saving' }[op.kind];
      if (!from) throw new Error(`A record of ${op.kind} ends with an answer`);
      if (op.state !== from) return false;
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
    'operations.leaveLine': ({ localConversationId, drafts }, { server, reads }) => transaction(() => {
      const line = reads.present(server);
      for (const offer of inputs.leftToOffers(localConversationId, line, drafts)) keepOffer(offer);
      for (const offer of acceptedOffers(localConversationId)) if (!rules.isOnLine(line, offer.accepted.line)) offerAgain(offer);
      return null;
    }),
    'operations.forget': ({ localConversationId }) => transaction(() => {
      for (const { opId, task } of offers()) {
        if (task.conversationId === localConversationId) db.prepare('DELETE FROM local_offers WHERE op_id = ?').run(opId);
      }
      db.prepare('DELETE FROM saved_copies WHERE conversation_id = ? OR copy_id = ?').run(localConversationId, localConversationId);
      inputs.forget(localConversationId);
      return null;
    }),
    'operations.openCopy': ({ conversationId, copyId }) => transaction(() => {
      db.prepare('INSERT INTO saved_copies (conversation_id, copy_id) VALUES (?, ?) ON CONFLICT (conversation_id) DO NOTHING').run(conversationId, copyId);
      return db.prepare('SELECT copy_id FROM saved_copies WHERE conversation_id = ?').get(conversationId).copy_id;
    }),
    'operations.copies': () => db.prepare('SELECT conversation_id, copy_id FROM saved_copies ORDER BY rowid').all()
      .map(row => ({ conversationId: row.conversation_id, copyId: row.copy_id })),
    'operations.closeCopy': ({ conversationId, copyId, line, drafts, folders }) => transaction(() => {
      const closed = db.prepare('DELETE FROM saved_copies WHERE conversation_id = ? AND copy_id = ?').run(conversationId, copyId).changes > 0;
      if (!closed) return false;
      for (const offer of offers()) {
        if (offer.task.conversationId === conversationId && rules.goesWithCopy(offer, line)) {
          saveOffer(rules.copiedOffer(offer, copyId, randomUUID(), folders));
        }
      }
      const waited = inputs.waitingToOffers(conversationId, drafts);
      for (const draft of drafts) {
        const offer = waited.find(({ opId }) => opId === draft.opId) ?? { ...draft, aside: true };
        keepOffer(rules.copiedOffer(offer, copyId, randomUUID(), folders));
      }
      return true;
    }),
    'operations.hadOther': ({ localConversationId, line, waiting }) => (!waiting && inputs.hadOther(localConversationId, line))
      || offers().some(({ task, origin }) => task.conversationId === localConversationId && origin && !rules.isOnLine(line, origin.line)),
    'operations.finish': ({ opId, version, open: following, offer, accepted, drafts }, { reads }) => transaction(() => {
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
        keepOffer(taken ? rules.takenOffer(message, revoke, inputOf(message), !accepted) : rules.untakenOffer(message, revoke, inputOf));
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
        reads.closed(record);
      }
      for (const record of end.left) release(record);
      if (following) open(following);
      return { done: true, record: null };
    }),
  };

  return {
    /** Keeps a message for the person to decide about, inside the transaction of the caller. */
    keepOffer,
    /** The runs of messages with a common origin, inside the transaction of the caller. */
    noteRun, withKnownRun,
    /** The message came back before a run took it. */
    dropRun({ root, messageId }) {
      db.prepare('DELETE FROM known_runs WHERE root_conversation_id = ? AND root_message_id = ? AND message_id = ?')
        .run(root.conversationId, root.messageId, messageId);
    },

    /**
     * Opens `operations` together with the files the first of them sends. `replaces` names the
     * offer whose message goes out again; one that is gone was answered already, and nothing opens.
     */
    openWithFiles(operations, upload, replaces) {
      const request = rules.operationRequests['operations.open'].parse({ operations });
      return transaction(() => {
        if (replaces !== undefined && !dropOffer(replaces)) throw new Error('The message was decided about already');
        const opened = begin(request.operations);
        if (upload) files.put(upload);
        return opened;
      });
    },

    /** `at`: the window that asks, the paired server or null, and what the connections have read (`connectionReads.cjs`). */
    dispatch(action, request, at) {
      if (!Object.hasOwn(actions, action)) throw new Error('Cloud: unsupported action');
      return actions[action](rules.operationRequests[action].parse(request), at);
    },

    /** Opens the record of a backup that `backup.cjs` puts in its place. */
    openBackup: value => add(rules.newOperation.parse(value)),
    /** The backup of the record is in its file (`backup.cjs`). */
    fileSaved: at => step(at, op => rules.changedOperation(op, { event: 'fileSaved' }, {}, null)),

    /** Whether the request ends a move to this computer that the server holds and no record here asked for. */
    endsUnknownMove: ({ method, params }) => method === 'handoff.toDevice.revoke'
      && !list().some(op => op.params.clientRequestId === params.targetRequestId),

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
