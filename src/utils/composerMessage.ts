import type { ComposerDraft } from '@/stores/composerDraftStore';
import { serializeReferences } from './referenceSerializer';

/** The words a draft is sent with: whom it addresses, the files it names (`fileContext`), what it quotes and the text. */
export function draftMessage({ text, references, selectedSkill, selectedAgent }: Pick<ComposerDraft, 'text' | 'references' | 'selectedSkill' | 'selectedAgent'>, fileContext = ''): string {
  const body = [fileContext, serializeReferences(references), text.trim() ? text : ''].filter(Boolean).join('\n\n');
  if (selectedAgent) return `@${selectedAgent.name}${body ? ` ${body}` : ''}`;
  if (selectedSkill) return `/${selectedSkill.name}${body ? ` ${body}` : ''}`;
  return body;
}

/** Whether a draft holds more than whom the next message is for. */
export const holdsMessage = ({ text, images, files, references }: Pick<ComposerDraft, 'text' | 'images' | 'files' | 'references'>): boolean =>
  text.trim().length > 0 || images.length > 0 || files.length > 0 || references.length > 0;
