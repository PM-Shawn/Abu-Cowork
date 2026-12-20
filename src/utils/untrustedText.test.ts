import { describe, expect, it } from 'vitest';
import { flattenUntrustedText, sanitizeUntrustedPromptField } from './untrustedText';

describe('sanitizeUntrustedPromptField', () => {
  it('flattens whitespace runs and line breaks to single spaces', () => {
    expect(sanitizeUntrustedPromptField('a\n\n b\t c')).toBe('a b c');
  });

  it.each(['​', '⁠', '⁣', '﻿', '‮', ' '])('turns the invisible character %j into a space', (ch) => {
    expect(sanitizeUntrustedPromptField(`a${ch}b`)).toBe('a b');
    expect(sanitizeUntrustedPromptField(ch)).toBe('');
  });

  it('cuts to the limit with an ellipsis', () => {
    expect(sanitizeUntrustedPromptField('x'.repeat(300))).toHaveLength(201);
  });

  // 「」 fences each fragment of the IM approval prompt; a fragment that kept them could close its fence.
  it('removes the fence characters of the IM approval prompt', () => {
    expect(sanitizeUntrustedPromptField('把「合同」和【附件】发出去')).toBe('把 合同 和 附件 发出去');
  });
});

describe('flattenUntrustedText', () => {
  it('keeps quotation brackets, which fence nothing on the desktop', () => {
    expect(flattenUntrustedText('把「合同」第 18 页和【附件】转成图片')).toBe('把「合同」第 18 页和【附件】转成图片');
  });

  it('flattens whitespace runs and line breaks to single spaces', () => {
    expect(flattenUntrustedText(' a\n\n b\t c ')).toBe('a b c');
  });

  it.each(['\u200B', '\u2060', '\u2063', '\uFEFF', '\u202E', '\u2028', '\u3000', '\u0007'])('turns the invisible character %j into a space', (ch) => {
    expect(flattenUntrustedText(`a${ch}b`)).toBe('a b');
    expect(flattenUntrustedText(ch)).toBe('');
  });

  it('does not cut the text', () => {
    expect(flattenUntrustedText('x'.repeat(300))).toHaveLength(300);
  });
});
