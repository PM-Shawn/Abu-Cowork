import { describe, expect, it } from 'vitest';
import { isPortableName, portablePathKey } from './libraryFiles.mjs';

describe('names every computer can hold', () => {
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
});
