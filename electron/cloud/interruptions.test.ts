import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { expect, it } from 'vitest';
import { testDir } from '../../server/src/testing/fixtures';

const require = createRequire(import.meta.url);

it.each([false, true])('records the runs interrupted by the confirmed exit across repeated before-quit events (cancel first=%s)', cancelFirst => {
  const { createInterruptions } = require('./interruptions.cjs');
  const dir = testDir();
  try {
    const app = new EventEmitter();
    const stored = createInterruptions(dir.path);
    let runs = [{ conversationId: 'earlier', state: 'running' }];
    const exit = stored.trackExit(app, () => runs);
    app.on('before-quit', () => exit.prepare());
    app.emit('before-quit');
    if (cancelFirst) {
      exit.cancel();
      expect(stored.list()).toEqual([]);
      runs = [{ conversationId: 'later', state: 'running' }];
      app.emit('before-quit');
    }
    runs = [];
    app.emit('before-quit');
    app.emit('will-quit');
    app.emit('quit');
    expect(createInterruptions(dir.path).list()).toEqual([cancelFirst ? 'later' : 'earlier']);
  } finally { dir.remove(); }
});

it('records a prepared immediate exit that has no before-quit or will-quit event', () => {
  const { createInterruptions } = require('./interruptions.cjs');
  const dir = testDir();
  try {
    const app = new EventEmitter();
    const stored = createInterruptions(dir.path);
    const exit = stored.trackExit(app, () => [{ conversationId: 'restart', state: 'running' }]);
    exit.prepare();
    app.emit('quit');
    expect(createInterruptions(dir.path).list()).toEqual(['restart']);
  } finally { dir.remove(); }
});

it('keeps interrupted conversations across restart and dismisses each prompt separately', () => {
  const { createInterruptions } = require('./interruptions.cjs');
  const dir = testDir();
  try {
    const stored = createInterruptions(dir.path);
    const registry = require('../sidecarRunRegistry.cjs').createSidecarRunRegistry({ now: () => 1 });
    registry.observeOutboundMeta({ method: 'agent.start', runId: 'run-1', rpcId: '1', conversationId: 'office' });
    stored.mark(registry.snapshot().runs);
    stored.mark([{ conversationId: 'done', state: 'terminal' }]);
    stored.mark([{ conversationId: 'travel', state: 'running' }]);
    const opened = createInterruptions(dir.path);
    expect(opened.list()).toEqual(['office', 'travel']);
    opened.dismiss('office');
    expect(stored.list()).toEqual(['travel']);
  } finally { dir.remove(); }
});
