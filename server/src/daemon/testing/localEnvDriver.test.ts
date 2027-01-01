import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Writable } from 'node:stream';
import { expect, it, onTestFinished, vi } from 'vitest';
import { LocalEnvDriver } from './localEnvDriver';

async function start(command: string[]) {
  const scratch = resolve('.agent');
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(resolve(scratch, 'local-env-'));
  const driver = new LocalEnvDriver(root);
  const handle = await driver.create('task');
  const session = handle.exec(command, { cwd: '/workspace', env: {} });
  const [leader] = driver.environments.get('task')!.processes;
  const group = -leader.pid!;
  const kill = process.kill;
  const closed = vi.fn();
  leader.once('close', closed);
  const close = once(leader, 'close');
  const outcome = Promise.allSettled([session.exit]);
  onTestFinished(async () => {
    vi.restoreAllMocks();
    if (!closed.mock.calls.length) kill(group, 'SIGKILL');
    await close;
    await rm(root, { recursive: true, force: true });
  });
  return { handle, session, leader, group, closed, close, outcome, kill };
}

async function stopDuringStart(action: 'destroy' | 'reclaim') {
  const { handle, session, leader, group, closed, close, outcome, kill } = await start([
    '/bin/sh', '-c', 'tail -f /dev/null & echo "$!"; wait',
  ]);
  const [pid] = await once(session.stdout, 'data');
  expect(kill(Number(pid), 0)).toBe(true);
  const leaderStates: (NodeJS.Signals | null)[] = [];
  vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
    if (target === group && signal === 'SIGKILL') {
      leaderStates.push(leader.signalCode);
      if (leaderStates.length === 1) return kill(leader.pid!, signal);
    }
    return kill(target, signal);
  });
  await handle[action]();
  if (action === 'reclaim') {
    expect(closed).not.toHaveBeenCalled();
    await close;
    expect(await outcome).toMatchObject([{ status: 'rejected', reason: new Error('Environment disconnected') }]);
    await handle.destroy();
  }
  expect(closed).toHaveBeenCalledOnce();
  expect(leaderStates.slice(0, 2)).toEqual([null, 'SIGKILL']);
  expect(() => kill(group, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
}

it('leaves no process when a command starts while its group is being stopped', () => stopDuringStart('destroy'));
it('leaves no process when reclaim misses a starting command', () => stopDuringStart('reclaim'));

it('reports a denied initial group signal to the caller of reclaim', async () => {
  const { handle, session, group, kill } = await start(['true']);
  expect(await session.exit).toBe(0);
  const denied = Object.assign(new Error('Permission denied'), { code: 'EPERM' });
  vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
    if (target === group && signal === 'SIGKILL') throw denied;
    return kill(target, signal);
  });
  await expect(handle.reclaim()).rejects.toBe(denied);
});

it('signals no group once every process has exited', async () => {
  const { handle, session, leader, close, group, kill } = await start(['true']);
  expect(await session.exit).toBe(0);
  (leader.stdio[4] as Writable).end();
  await close;
  expect(() => kill(group, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
  const signals = vi.spyOn(process, 'kill');
  await handle.destroy();
  expect(signals).not.toHaveBeenCalled();
});
