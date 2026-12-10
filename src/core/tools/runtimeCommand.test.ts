import { describe, expect, it } from 'vitest';
import { parseRuntimeCommand } from './runtimeCommand';

describe('runtime argv command', () => {
  it('uses the dependency parser for quoted arguments without another evaluation', () => {
    expect(parseRuntimeCommand('printf "%s" "report && echo secondary"')).toEqual({
      program: 'printf', args: ['%s', 'report && echo secondary'],
    });
    expect(parseRuntimeCommand("printf '%s' '$HOME'")).toEqual({ program: 'printf', args: ['%s', '$HOME'] });
  });

  it.each([
    'printf report && echo secondary > /work/secondary.txt', 'printf report; echo secondary',
    'printf report | tee /work/secondary.txt', 'printf report > /work/secondary.txt',
    'printf report &', 'printf report*', 'printf $HOME', 'printf ${HOME}',
    'printf $(touch /work/secondary.txt)', 'printf <(touch /work/secondary.txt)',
    'printf report # comment', 'printf report\necho secondary', '', ' ', 'printf "unclosed',
    'printf report`touch /work/secondary.txt`', 'VAR=value printf report', 'if true; then printf report; fi',
    '(printf report)', 'printf report{one,two}', 'printf $((1+2))',
  ])('refuses unsupported execution syntax: %s', command => {
    expect(() => parseRuntimeCommand(command)).toThrow();
  });

  it('refuses oversized and NUL-containing input', () => {
    expect(() => parseRuntimeCommand('a'.repeat(65_537))).toThrow();
    expect(() => parseRuntimeCommand('printf\0report')).toThrow();
    expect(() => parseRuntimeCommand("printf $'\\x00' ")).toThrow();
  });
});
