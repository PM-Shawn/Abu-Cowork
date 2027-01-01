import { setImmediate as nextTurn } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { runWithConcurrency } from '@/core/agent/agentBatch';
import { createExpertWork } from './expertWork';

function tracked(written: () => Promise<void> = async () => {}) {
  const reports: boolean[] = [];
  return { reports, work: createExpertWork(working => reports.push(working), written) };
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) await nextTurn();
}

const steps = (count: number) => Array.from({ length: count }, () => Promise.withResolvers<void>());

it('reports a batch at work until its last expert has ended, across the change from one expert to the next', async () => {
  const { reports, work } = tracked();
  const ends = steps(4);
  const batch = runWithConcurrency(ends, 2, end => work.during(() => end.promise));
  await settle();
  expect(reports).toEqual([true]);
  for (const end of ends.slice(0, 3)) {
    end.resolve();
    await settle();
  }
  expect(reports).toEqual([true]);
  ends[3].resolve();
  await batch;
  await settle();
  expect(reports).toEqual([true, false]);
});

it('counts an expert at rest only while every tool call it has under way waits for the person', async () => {
  const { reports, work } = tracked();
  const [command, person, second] = steps(3);
  const expert = work.during(async () => {
    await Promise.all([work.call(() => work.withPerson(() => person.promise)), work.call(() => command.promise)]);
    await second.promise;
  });
  await settle();
  expect(reports).toEqual([true]);
  command.resolve();
  await settle();
  expect(reports).toEqual([true, false]);
  person.resolve();
  await settle();
  expect(reports).toEqual([true, false, true]);
  second.resolve();
  await expert;
  await settle();
  expect(reports).toEqual([true, false, true, false]);
});

it('keeps an expert at work while another one waits for the person at two pages', async () => {
  const { reports, work } = tracked();
  const [person, other] = steps(2);
  const pages = work.during(() => Promise.all([1, 2].map(() => work.call(() => work.withPerson(() => person.promise)))));
  const files = work.during(() => other.promise);
  await settle();
  expect(reports).toEqual([true]);
  other.reject(new Error('The expert failed'));
  await expect(files).rejects.toThrow('The expert failed');
  await settle();
  expect(reports).toEqual([true, false]);
  person.resolve();
  await pages;
});

it('reports the end of the work once what was recorded is written, also what was recorded while it waited', async () => {
  const writes: PromiseWithResolvers<void>[] = [];
  const { reports, work } = tracked(() => {
    writes.push(Promise.withResolvers<void>());
    return writes.at(-1)!.promise;
  });
  await work.during(async () => {});
  await settle();
  expect(reports).toEqual([true]);
  await work.during(async () => {});
  writes[0].resolve();
  await settle();
  expect(writes).toHaveLength(2);
  expect(reports).toEqual([true]);
  writes[1].reject(new Error('The disk is full'));
  await settle();
  expect(reports).toEqual([true, false]);
});

it('reports nothing for a page of the conversation itself and refuses a call outside an expert', async () => {
  const { reports, work } = tracked();
  await work.withPerson(() => nextTurn());
  await settle();
  expect(reports).toEqual([]);
  expect(() => work.call(async () => {})).toThrow('outside its expert');
});
