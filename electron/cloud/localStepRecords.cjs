'use strict';

const { DatabaseSync } = require('node:sqlite');
const { z } = require('zod');

const requestSchema = z.object({
  serverId: z.string().min(1), deviceId: z.string().min(1), conversationId: z.string().min(1),
  toolUseId: z.string().min(1), tool: z.string().min(1), argsSha256: z.string().regex(/^[0-9a-f]{64}$/),
  attempt: z.number().int().nonnegative().default(0),
});

function openLocalStepRecords(filename) {
  const db = new DatabaseSync(filename);
  db.exec(`PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS step_attempts (
      server TEXT NOT NULL, device TEXT NOT NULL, call TEXT NOT NULL, identity TEXT NOT NULL,
      attempt INTEGER NOT NULL, result TEXT, PRIMARY KEY(server,device,call)
    ) STRICT;`);
  return {
    dispatch(action, raw) {
      const p = requestSchema.parse(raw);
      const key = [p.serverId, p.deviceId, p.toolUseId];
      const identity = JSON.stringify([p.conversationId, p.tool, p.argsSha256]);
      const row = db.prepare('SELECT identity,attempt,result FROM step_attempts WHERE server=? AND device=? AND call=?').get(...key);
      if (row && row.identity !== identity) throw new Error('Device tool call identity changed');
      if (action === 'localStep.lookup') {
        if (!row) return null;
        if (row.result !== null) return JSON.parse(row.result);
        if (p.attempt > row.attempt) return null;
        throw new Error('Device tool outcome is unknown');
      }
      if (action === 'localStep.begin') {
        const begun = db.prepare(`INSERT INTO step_attempts(server,device,call,identity,attempt) VALUES(?,?,?,?,?) ON CONFLICT(server,device,call)
          DO UPDATE SET attempt=excluded.attempt WHERE step_attempts.result IS NULL AND excluded.attempt > step_attempts.attempt`)
          .run(...key, identity, p.attempt);
        if (!begun.changes) throw new Error('This device step has already started');
      } else if (action === 'localStep.complete') {
        const reply = z.strictObject({ result: z.json() }).parse(raw.reply);
        // An earlier attempt that ends late says nothing about the one that followed it.
        db.prepare(`INSERT INTO step_attempts VALUES(?,?,?,?,?,?) ON CONFLICT(server,device,call)
          DO UPDATE SET attempt=excluded.attempt, result=excluded.result
          WHERE step_attempts.result IS NULL AND excluded.attempt >= step_attempts.attempt`).run(...key, identity, p.attempt, JSON.stringify(reply));
      } else throw new Error('Unknown local step record action');
      return null;
    },
    close() { db.close(); },
  };
}

module.exports = { openLocalStepRecords };
