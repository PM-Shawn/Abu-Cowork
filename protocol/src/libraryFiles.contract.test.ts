import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isPortableName, portablePathKey } from './libraryFiles.mjs';

describe('names every computer can hold', () => {
  // The default macOS volume resolves all four spellings through the same directory entry.
  it.runIf(process.platform === 'darwin').each([
    ['σ.txt', 'ς.txt'], ['ß', 'ss'], ['İ', 'i\u0307'], ['Café', 'Cafe\u0301'],
  ])('matches the macOS volume for %s and %s', (left, right) => {
    mkdirSync('.agent', { recursive: true });
    const root = mkdtempSync('.agent/volume-names-');
    try {
      writeFileSync(join(root, left), 'report', { flag: 'wx' });
      expect(existsSync(join(root, right))).toBe(true);
      expect(portablePathKey(left)).toBe(portablePathKey(right));
    } finally {
      rmSync(root, { recursive: true });
    }
  });
  it('refuses Windows device names, names Windows trims and names over 255 bytes in UTF-8', () => {
    expect(isPortableName('Report.txt')).toBe(true);
    expect(isPortableName('CON.txt')).toBe(false);
    expect(isPortableName('lpt1')).toBe(false);
    expect(isPortableName('notes.')).toBe(false);
    expect(isPortableName('a:b.txt')).toBe(false);
    expect(isPortableName('a'.repeat(255))).toBe(true);
    expect(isPortableName('a'.repeat(256))).toBe(false);
    expect(isPortableName('报'.repeat(85))).toBe(true);
    expect(isPortableName('报'.repeat(86))).toBe(false);
  });

  it('gives one key to paths a computer may hold as one file: another case or another Unicode spelling', () => {
    expect(portablePathKey('Docs/Report.txt')).toBe(portablePathKey('docs/report.txt'));
    expect(portablePathKey('Café.txt')).toBe(portablePathKey('Café.txt'.normalize('NFD')));
    expect(portablePathKey('a/b.txt')).not.toBe(portablePathKey('a/c.txt'));
  });

  it('gives one key to names NTFS compares as one through its uppercase table', () => {
    // NTFS turns each character into its uppercase: dotless ı becomes I, as i does.
    expect(portablePathKey('ı.txt')).toBe(portablePathKey('I.txt'));
    expect(portablePathKey('ı.txt')).toBe(portablePathKey('i.txt'));
    expect(portablePathKey('dır/report.txt')).toBe(portablePathKey('DIR/Report.txt'));
  });
});
