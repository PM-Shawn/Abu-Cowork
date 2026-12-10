'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { z } = require('zod');

function createInterruptions(directory) {
  const file = path.join(directory, 'interruptions.json');
  const list = () => fs.existsSync(file) ? z.array(z.string().min(1)).parse(JSON.parse(fs.readFileSync(file, 'utf8'))) : [];
  function save(ids) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file + '.new', JSON.stringify(ids), { mode: 0o600, flush: true });
    fs.renameSync(file + '.new', file);
  }
  function mark(runs) {
    const active = runs.filter(run => run.state !== 'terminal' && typeof run.conversationId === 'string').map(run => run.conversationId);
    if (active.length) save([...new Set([...list(), ...active])]);
  }
  return {
    list,
    dismiss(id) { save(list().filter(item => item !== id)); },
    mark,
    trackExit(app, currentRuns) {
      let runs;
      app.once('quit', () => { if (runs) mark(runs); });
      return {
        prepare() { runs ??= currentRuns(); },
        cancel() { runs = undefined; },
      };
    },
  };
}

module.exports = { createInterruptions };
