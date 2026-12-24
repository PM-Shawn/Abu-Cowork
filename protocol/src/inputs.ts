/** Whether an input may have run. It only moves forward. */
export const INPUT_FACTS = ['never', 'mayHaveRun', 'finished'] as const;
export type InputFact = (typeof INPUT_FACTS)[number];

export interface InputAttachment {
  name: string;
  size: number;
  sha256: string;
}

/** The text both sides take the SHA-256 of, so the same words with the same files have one digest. */
export function inputDigestSource(content: string, attachments: readonly InputAttachment[]): string {
  return JSON.stringify([content, attachments.map(({ name, size, sha256 }) => [name, size, sha256.toLowerCase()])]);
}
