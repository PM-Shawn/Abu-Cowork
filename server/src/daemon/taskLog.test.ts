import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { TaskLogEntry } from '@/core/agent/taskLogEntry';
import { testStore } from '../testing/fixtures';
import { appendTaskLog, taskLogFile } from './taskLog';

let fixture: ReturnType<typeof testStore>;
beforeEach(() => { fixture = testStore(); });
afterEach(() => fixture.dispose());

const task = (id: string) => ({
  id, summary: `Task ${id}`, category: 'writing' as const, toolsUsed: ['write_file'], skillUsed: null, agentUsed: null, success: true,
});
const read = () => JSON.parse(readFileSync(taskLogFile(fixture.store), 'utf8')) as TaskLogEntry[];

it('adds each task once, with the time of the server', () => {
  appendTaskLog(fixture.store, task('a'));
  appendTaskLog(fixture.store, task('b'));
  appendTaskLog(fixture.store, task('a'));
  expect(read()).toEqual([{ ...task('a'), timestamp: fixture.clock() }, { ...task('b'), timestamp: fixture.clock() }]);
});

it('keeps the latest 500 tasks', () => {
  for (let i = 0; i < 502; i++) appendTaskLog(fixture.store, task(String(i)));
  expect(read()).toHaveLength(500);
  expect(read()[0].id).toBe('2');
});
