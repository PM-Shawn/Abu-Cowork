'use strict';

const { DatabaseSync } = require('node:sqlite');
const { z } = require('zod');

const requestSchema = z.object({
  serverId: z.string().min(1), deviceId: z.string().min(1), conversationId: z.string().min(1),
  toolUseId: z.string().min(1), tool: z.string().min(1), argsSha256: z.string().regex(/^[0-9a-f]{64}$/),
});

function openLocalStepRecords(filename) {
  const db = new DatabaseSync(filename);
  db.exec(`PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS steps (
      server TEXT NOT NULL, device TEXT NOT NULL, call TEXT NOT NULL, identity TEXT NOT NULL, result TEXT,
      PRIMARY KEY(server,device,call)
    ) STRICT;`);
  return {
    dispatch(action, raw) {
      const p = requestSchema.parse(raw);
      const key = [p.serverId, p.deviceId, p.toolUseId];
      const identity = JSON.stringify([p.conversationId, p.tool, p.argsSha256]);
      const row = db.prepare('SELECT identity,result FROM steps WHERE server=? AND device=? AND call=?').get(...key);
      if (row && row.identity !== identity) throw new Error('Device tool call identity changed');
      if (action === 'localStep.lookup') {
        if (!row) return null;
        if (row.result === null) throw new Error('Device tool outcome is unknown');
        return JSON.parse(row.result);
      }
      if (action === 'localStep.begin') {
        db.prepare('INSERT INTO steps(server,device,call,identity) VALUES(?,?,?,?)').run(...key, identity);
      } else if (action === 'localStep.complete') {
        const reply = z.strictObject({ result: z.json() }).parse(raw.reply);
        db.prepare(`INSERT INTO steps VALUES(?,?,?,?,?) ON CONFLICT(server,device,call)
          DO UPDATE SET result=excluded.result WHERE steps.result IS NULL`).run(...key, identity, JSON.stringify(reply));
      } else throw new Error('Unknown local step record action');
      return null;
    },
    close() { db.close(); },
  };
}

module.exports = { openLocalStepRecords };
