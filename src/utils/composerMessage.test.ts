import { describe, expect, it } from 'vitest';
import type { ComposerDraft } from '@/stores/composerDraftStore';
import { draftMessage, holdsMessage } from './composerMessage';

const EMPTY: ComposerDraft = { text: '', images: [], files: [], references: [], selectedSkill: null, selectedAgent: null };
const agent = { name: 'reader' } as ComposerDraft['selectedAgent'];
const skill = { name: 'pdf' } as ComposerDraft['selectedSkill'];

describe('draftMessage', () => {
  it.each([
    ['the text as it was typed', { text: ' Sort them\n' }, '', ' Sort them\n'],
    ['the files before the text', { text: 'Sort them' }, '[Attachment: `/a`]', '[Attachment: `/a`]\n\nSort them'],
    ['whom the message is for', { text: 'Sort them', selectedAgent: agent }, '', '@reader Sort them'],
    ['the skill it asks for', { text: 'Sort them', selectedSkill: skill }, '', '/pdf Sort them'],
    ['a skill with no words', { text: '  ', selectedSkill: skill }, '', '/pdf'],
  ])('gives %s', (_name, draft, files, message) => {
    expect(draftMessage({ ...EMPTY, ...draft }, files)).toBe(message);
  });
});

describe('holdsMessage', () => {
  it.each<[string, Partial<ComposerDraft>, boolean]>([
    ['spaces', { text: ' \n' }, false],
    ['a chosen skill alone', { selectedSkill: skill }, false],
    ['words', { text: 'a' }, true],
    ['a file', { files: [{ id: 'f', path: '/a', name: 'a' }] }, true],
  ])('%s', (_name, draft, holds) => {
    expect(holdsMessage({ ...EMPTY, ...draft })).toBe(holds);
  });
});
