import type { Conversation } from '@/types';

type ServerCopyFields = Pick<Conversation, 'shownFrom' | 'savedAs' | 'savedCopy' | 'localOnly'>;

/** What a conversation keeps of the server data it has or had to do with, each field only while it has a value. */
export function serverCopyFields({ shownFrom, savedAs, savedCopy, localOnly }: ServerCopyFields): ServerCopyFields {
  return { ...(shownFrom && { shownFrom }), ...(savedAs && { savedAs }), ...(savedCopy && { savedCopy }), ...(localOnly && { localOnly }) };
}
