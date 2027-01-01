import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

/** Library names of a requirements file, by the lines that pin a version. */
function pinned(file: string): Map<string, string> {
  const lines = readFileSync(new URL(`../../../${file}`, import.meta.url), 'utf8').split('\n');
  return new Map(lines.flatMap((line) => {
    const pin = /^([\w.-]+)==([\w.]+)/.exec(line);
    return pin ? [[pin[1].toLowerCase(), pin[2]] as const] : [];
  }));
}

it('installs in the task image every library the office and PDF skills use on the computer', () => {
  const image = pinned('server/image/task-requirements.txt');
  const desktop = pinned('electron/runtime/python-requirements.in');
  expect(desktop.size).toBeGreaterThan(0);
  expect([...desktop.keys()].filter(name => !image.has(name))).toEqual([]);
});

it('locks the versions the image asks for', () => {
  const image = pinned('server/image/task-requirements.txt');
  for (const [name, version] of pinned('server/image/task-requirements.in')) expect(image.get(name), name).toBe(version);
});
