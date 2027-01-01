import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CommandLog, readCommandLog, RECOVERED_OUTPUT_BYTES } from './commandLog';

let directory: string;
let file: string;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  directory = mkdtempSync(path.join(process.cwd(), '.agent', 'command-log-'));
  file = path.join(directory, 'output', 'call.log');
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
  vi.useRealTimers();
});

it('keeps the last limit bytes, from a whole character, and writes them a second after the output changed', async () => {
  const log = new CommandLog(file, 7, () => true);
  expect(statSync(file).size).toBe(0);
  log.append(Buffer.from('0123456'));
  log.append(Buffer.from('é末尾'));
  expect(statSync(file).size).toBe(0);
  await vi.advanceTimersByTimeAsync(1_000);
  // The last 7 bytes start inside "é"; the log starts at the next character.
  expect(readFileSync(file, 'utf8')).toBe('末尾');
});

it('writes nothing once the run service halted', () => {
  const state = { writable: true };
  const log = new CommandLog(file, 1024, () => state.writable);
  log.append(Buffer.from('before'));
  log.flush();
  state.writable = false;
  log.append(Buffer.from(' after'));
  log.flush();
  expect(readFileSync(file, 'utf8')).toBe('before');
});

it('reads back at most the last RECOVERED_OUTPUT_BYTES of a log', () => {
  writeFileSync(path.join(directory, 'big.log'), `HEAD${'x'.repeat(RECOVERED_OUTPUT_BYTES)}END`);
  const text = readCommandLog(path.join(directory, 'big.log'))!;
  expect(text).toHaveLength(RECOVERED_OUTPUT_BYTES);
  expect(text.endsWith('xEND')).toBe(true);
  expect(readCommandLog(path.join(directory, 'missing.log'))).toBeUndefined();
});
