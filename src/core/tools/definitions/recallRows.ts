export interface RecallRow {
  /** Present where the conversation can be read through its id. */
  id?: string;
  title: string; updatedAt: number; messageCount: number;
}

export function matchesQuery(text: string, tokens: string[]): boolean {
  const lower = text.toLowerCase();
  return tokens.some(token => lower.includes(token));
}

export function matchConversations<T extends RecallRow>(rows: T[], tokens: string[], limit: number): T[] {
  return rows.filter(c => c.messageCount >= 2 && (!tokens.length || matchesQuery(c.title || '', tokens)))
    .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
}
