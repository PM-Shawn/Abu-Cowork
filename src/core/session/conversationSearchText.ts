/**
 * The text of a conversation that full-text search covers, and the queries of
 * that search. The desktop's catalog (`electron/catalogDb.cjs`, through the
 * bundle of `ledgerReader.ts`) and the cloud server's index
 * (`server/src/daemon/conversationSearch.ts`) both run this module, so a search
 * finds the same conversations in both places. `likeSnippet` gives the server
 * the snippet `buildLikeSnippet` gives the catalog. It performs no I/O.
 */
import type { Message } from '@/types';

/** Marks the start and the end of the match in a snippet (STX and ETX). */
const MATCH_START = '\u0002';
const MATCH_END = '\u0003';
/** Characters shown on each side of a match by `likeSnippet`. */
const SNIPPET_WINDOW = 32;
/** The trigram index answers queries of at least this many characters. */
export const TRIGRAM_MIN_CHARS = 3;

/** The first text of a message's content. */
export function firstMessageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  for (const item of content as unknown[]) {
    if (item && typeof item === 'object' && 'type' in item && item.type === 'text' && 'text' in item && typeof item.text === 'string') return item.text;
  }
  return '';
}

/** One line per message, without system notes and compaction boundaries. */
export function searchableText(messages: readonly Message[]): string {
  return messages
    .filter((message) => message.isSystem !== true && !(typeof message.id === 'string' && message.id.startsWith('compact-boundary-')))
    .map((message) => `${typeof message.role === 'string' ? message.role : ''}: ${firstMessageText(message.content)}`)
    .join('\n');
}

/** A query as one FTS5 phrase. */
export function matchPhrase(query: string): string {
  return `"${query.replace(/"/g, '""')}"`;
}

/** A query as a `LIKE … ESCAPE '\'` pattern that finds it anywhere. */
export function likePattern(query: string): string {
  return `%${query.replace(/[\\%_]/g, '\\$&')}%`;
}

/** ASCII letters only, as SQLite's `LIKE` compares them. */
function asciiLower(character: string): string {
  return character >= 'A' && character <= 'Z' && character.length === 1 ? character.toLowerCase() : character;
}

function indexOfIgnoringAsciiCase(characters: readonly string[], needle: readonly string[]): number {
  if (needle.length === 0) return -1;
  for (let start = 0; start <= characters.length - needle.length; start += 1) {
    if (needle.every((character, offset) => asciiLower(characters[start + offset]) === character)) return start;
  }
  return -1;
}

/** The part of `body` around the first match of `query`, with the match marked. */
export function likeSnippet(body: string, query: string): string {
  const characters = Array.from(body);
  const needle = Array.from(query).map(asciiLower);
  const start = indexOfIgnoringAsciiCase(characters, needle);
  if (start < 0) return characters.slice(0, SNIPPET_WINDOW).join('');
  const end = start + needle.length;
  const from = Math.max(0, start - SNIPPET_WINDOW);
  const to = Math.min(characters.length, end + SNIPPET_WINDOW);
  return [
    from > 0 ? '…' : '',
    ...characters.slice(from, start), MATCH_START, ...characters.slice(start, end), MATCH_END, ...characters.slice(end, to),
    to < characters.length ? '…' : '',
  ].join('');
}
