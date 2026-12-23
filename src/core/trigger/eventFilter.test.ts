import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Trigger } from '@/types/trigger';
import { matchesEventFilter, matchGlob } from './eventFilter';

describe('matchGlob', () => {
  it.each([
    ['report.csv', '*.csv', true],
    ['REPORT.CSV', '*.csv', true],
    ['report.csv.bak', '*.csv', false],
    ['report-1.csv', 'report-?.csv', true],
    ['report-12.csv', 'report-?.csv', false],
    ['reportXcsv', 'report.csv', false],
    ['a(b)+[c].txt', 'a(b)+[c].*', true],
    ['周报.docx', '*报*', true],
    ['aXbXc', 'a*b*c', true],
    ['aXbX', 'a*b*c', false],
    ['anything', '*', true],
    ['', '*', true],
    ['', '', true],
    ['a', '', false],
    ['abab', '*ab', true],
    ['İstanbul.csv', '?stanbul.csv', true],
    ['İstanbul.csv', 'istanbul.csv', false],
    ['ΛΟΓΟΣ.txt', 'λογοσ.txt', true],
    ['λόγος.txt', 'ΛΌΓΟΣ.TXT', true],
    ['Straße.txt', 'STRASSE.txt', false],
    ['ısı.txt', 'ISI.txt', false],
  ])('%s against %s: %s', (name, pattern, expected) => {
    expect(matchGlob(name, pattern)).toBe(expected);
  });

  it('answers at once for a pattern of many stars that fits nothing', () => {
    expect(matchGlob('a'.repeat(200), `${'*a'.repeat(60)}*b`)).toBe(false);
  });
});

describe('matchesEventFilter', () => {
  const trigger = { filter: { type: 'regex', field: 'message', pattern: 'E\\d+' } } as Trigger;
  afterEach(() => vi.restoreAllMocks());

  it('runs the pattern with the test it is given', () => {
    const testPattern = vi.fn(() => true);

    expect(matchesEventFilter(trigger, { message: 'fine' }, testPattern)).toBe(true);
    expect(testPattern).toHaveBeenCalledWith('E\\d+', 'fine');
  });

  it('does not match when the test gives up', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(matchesEventFilter(trigger, { message: 'E1' }, () => { throw new Error('Script execution timed out'); })).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
  });
});
