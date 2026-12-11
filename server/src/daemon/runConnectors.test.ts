import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { testDir, type TestDir } from '../testing/fixtures';
import { removeLeftoverConnectors } from './runConnectors';
import { LocalConnectorDriver } from './testing/localEnvDriver';

describe('removeLeftoverConnectors', () => {
  const dirs: TestDir[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) dir.remove(); });

  function setup() {
    const dir = testDir();
    dirs.push(dir);
    const dataDir = join(dir.path, 'data');
    return { dataDir, driver: new LocalConnectorDriver(join(dir.path, 'connector-env')) };
  }

  it('deletes every connector environment and connector folder, logs each environment and leaves task folders', async () => {
    const { dataDir, driver } = setup();
    for (const id of ['connector-one', 'connector-two']) {
      await driver.create(id);
      mkdirSync(join(dataDir, 'workspaces', id), { recursive: true });
    }
    // A folder whose environment was never created, and the folders of tasks.
    for (const name of ['connector-three', 'task', 'connectors']) mkdirSync(join(dataDir, 'workspaces', name), { recursive: true });
    const task = await driver.create('task');
    const lines: string[] = [];

    await removeLeftoverConnectors(dataDir, async () => driver, line => lines.push(line));

    expect([...driver.environments.keys()]).toEqual(['task']);
    expect(readdirSync(join(dataDir, 'workspaces')).sort()).toEqual(['connectors', 'task']);
    expect(lines).toEqual([
      '[connectors] removed connector environment connector-one, left by an earlier daemon',
      '[connectors] removed connector environment connector-two, left by an earlier daemon',
    ]);
    await task.destroy();
  });

  it('starts over a data directory without connector folders', async () => {
    const { dataDir, driver } = setup();
    const lines: string[] = [];
    await removeLeftoverConnectors(dataDir, async () => driver, line => lines.push(line));
    expect(lines).toEqual([]);
    expect(existsSync(join(dataDir, 'workspaces'))).toBe(false);
  });

  it('fails when no driver answers, and removes nothing', async () => {
    const { dataDir, driver } = setup();
    await driver.create('connector-one');
    mkdirSync(join(dataDir, 'workspaces', 'connector-one'), { recursive: true });
    await expect(removeLeftoverConnectors(dataDir, async () => null, () => {})).rejects.toThrow('leftover connector environments remain');
    expect(driver.environments.has('connector-one')).toBe(true);
    expect(existsSync(join(dataDir, 'workspaces', 'connector-one'))).toBe(true);
    await driver.remove('connector-one');
  });

  it('stops at an environment it cannot delete, before its folder', async () => {
    const { dataDir, driver } = setup();
    await driver.create('connector-one');
    mkdirSync(join(dataDir, 'workspaces', 'connector-one'), { recursive: true });
    driver.remove = async () => { throw new Error('envctl refused'); };
    await expect(removeLeftoverConnectors(dataDir, async () => driver, () => {})).rejects.toThrow('envctl refused');
    expect(existsSync(join(dataDir, 'workspaces', 'connector-one'))).toBe(true);
  });
});
