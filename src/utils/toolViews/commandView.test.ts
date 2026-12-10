import { describe, expect, it } from 'vitest';
import type { CommandOutcome, ToolCall } from '@/types';
import { linesOmittedMarker } from '@/core/context/truncation';
import { DURABLE_RESULT_OMITTED_NOTE, boundToolCallRichContent } from '@/core/session/durableToolResultContent';
import { COMMAND_OUTPUT_CUT_NOTE, type ToolResultRow } from '@/utils/toolResultFold';
import { boundToolResult } from '@/core/context/toolResultSpill';
import { outcomesAfterSpill } from '@/core/tools/helpers/toolOutcomes';
import { buildConversationBranchFilePlan, markBranchFilesMissing } from '@/core/session/conversationBranchFiles';
import { MISSING_NOTE } from '@/core/session/toolResultFileReference';
import { commandOutputSections } from './commandView';

/** The result run_command returns, with the positions it records after joining. */
function commandResult(
  stdout: string,
  stderr: string,
  exitCode: number,
  lead?: string,
): { text: string; outcome: CommandOutcome } {
  const outcome: CommandOutcome = { exitCode };
  const parts: string[] = [];
  const nextStart = (): number => (parts.length === 0 ? 0 : parts.join('\n\n').length + 2);
  if (lead) parts.push(lead);
  if (stdout) {
    const start = nextStart() + 'stdout:\n'.length;
    parts.push(`stdout:\n${stdout}`);
    outcome.stdout = [start, start + stdout.length];
  }
  if (stderr) {
    const start = nextStart() + 'stderr:\n'.length;
    parts.push(`stderr:\n${stderr}`);
    outcome.stderr = [start, start + stderr.length];
  }
  parts.push(`exit code: ${exitCode}`);
  return { text: parts.join('\n\n'), outcome };
}

function texts(rows: ToolResultRow[] | null): string[] | null {
  return rows === null ? null : rows.map((row) => (row.kind === 'text' ? row.text : `<${row.note}>`));
}

describe('commandOutputSections', () => {
  it('splits both sections by their positions', () => {
    const { text, outcome } = commandResult('a\nb', 'warn', 1);
    const sections = commandOutputSections(text, outcome);
    expect(texts(sections.stdout)).toEqual(['a', 'b']);
    expect(texts(sections.stderr)).toEqual(['warn']);
    expect(sections.whole).toBeNull();
  });

  it('gives one section alone', () => {
    const { text, outcome } = commandResult('', 'only error', 2);
    const sections = commandOutputSections(text, outcome);
    expect(sections.stdout).toBeNull();
    expect(texts(sections.stderr)).toEqual(['only error']);
    expect(sections.whole).toBeNull();
  });

  it('gives nothing for a silent command', () => {
    const sections = commandOutputSections('exit code: 0', { exitCode: 0 });
    expect(sections).toEqual({ stdout: null, stderr: null, whole: null });
  });

  it('shows the stored text of a result the one bound cut, whose section positions are gone', async () => {
    const stdout = Array.from({ length: 12000 }, (_, i) => `out ${i + 1}`).join('\n');
    const { text: full, outcome } = commandResult(stdout, 'build failed', 1);
    const text = await boundToolResult({
      toolCallId: 'tc', toolName: 'run_command', input: {}, result: full, writeFile: async () => '/data/results/tc.txt',
    });
    expect(text).not.toBe(full);
    const stored = outcomesAfterSpill({ commandOutcome: outcome }, text)!.commandOutcome;
    expect(stored).toEqual({ exitCode: 1 });

    const sections = commandOutputSections(text, stored);
    expect(sections.stdout).toBeNull();
    expect(sections.stderr).toBeNull();
    const whole = texts(sections.whole)!;
    expect(whole.slice(0, 2)).toEqual(['stdout:', 'out 1']);
    expect(whole).toContain('<charsNotRead>');
    expect(whole.slice(-4)).toEqual(['stderr:', 'build failed', '', 'exit code: 1']);
  });

  it('shows the stored text in a branch whose copy of the full output is missing', async () => {
    const stdout = Array.from({ length: 12000 }, (_, i) => `out ${i + 1}`).join('\n');
    const { text: full, outcome } = commandResult(stdout, 'build failed', 1);
    const spilled = await boundToolResult({
      toolCallId: 'tc_1', toolName: 'run_command', input: {}, result: full,
      writeFile: async () => '/app/conversations/source/results/tc_1.txt',
    });
    const call: ToolCall = {
      id: 'tc_1', name: 'run_command', input: {}, result: spilled,
      commandOutcome: outcomesAfterSpill({ commandOutcome: outcome }, spilled)!.commandOutcome,
    };
    const plan = buildConversationBranchFilePlan({
      sourceConversationId: 'source', childConversationId: 'child',
      sourceDirectory: '/app/conversations/source', childDirectory: '/app/conversations/child',
      messages: [{ id: 'child-assistant', role: 'assistant', content: 'Done', timestamp: 1, toolCalls: [call] }],
      messageIdMap: new Map(), entries: [],
    });
    // The source conversation's results/tc_1.txt is gone, so the host records its copy as missing
    // (electron/conversationBranchFiles.cjs) and the last line says the file is unavailable.
    expect(plan.files.map((file) => file.sourceRelPath)).toEqual(['results/tc_1.txt']);
    markBranchFilesMissing(plan, '/app/conversations/child', new Set([plan.files[0].targetRelPath]));
    const branched = plan.messages[0].toolCalls![0];
    expect(branched.result!.slice(branched.result!.lastIndexOf('\n') + 1)).toBe(MISSING_NOTE);
    expect(branched.commandOutcome).toEqual({ exitCode: 1 });

    const sections = commandOutputSections(branched.result!, branched.commandOutcome);
    expect(sections.stdout).toBeNull();
    expect(sections.stderr).toBeNull();
    // All three null is what the step shows as "no output".
    expect(sections.whole).not.toBeNull();
    const whole = texts(sections.whole)!;
    expect(whole.slice(0, 2)).toEqual(['stdout:', 'out 1']);
    expect(whole).toContain('<charsNotRead>');
    // Like the note it replaces, the line about the missing file is for the model, not a row.
    expect(whole.slice(-4)).toEqual(['stderr:', 'build failed', '', 'exit code: 1']);
  });

  it('says the rest was not saved, not that there was no output, when the storage budget cuts a result the one bound cut', async () => {
    const stdout = Array.from({ length: 12000 }, (_, i) => `out ${i + 1}`).join('\n');
    const { text: full, outcome } = commandResult(stdout, 'build failed', 2);
    const spilled = await boundToolResult({
      toolCallId: 'tc', toolName: 'run_command', input: {}, result: full, writeFile: async () => '/data/results/tc.txt',
    });
    const call: ToolCall = {
      id: 'tc', name: 'run_command', input: {}, result: spilled,
      commandOutcome: outcomesAfterSpill({ commandOutcome: outcome }, spilled)!.commandOutcome,
    };
    // The room left in the list's storage budget is smaller than this call (newer pictures of
    // the same turn took the rest of it): the budget keeps the call, its exit code included,
    // and replaces its text with the storage note, so the spill note is gone.
    const [stored] = boundToolCallRichContent([call], { maxBytes: 2_000, maxImages: 8 })!;
    expect(stored.result).toBe(DURABLE_RESULT_OMITTED_NOTE);
    expect(stored.commandOutcome).toEqual({ exitCode: 2 });

    const sections = commandOutputSections(stored.result!, stored.commandOutcome);
    expect(sections.stdout).toBeNull();
    expect(sections.stderr).toBeNull();
    expect(texts(sections.whole)).toEqual(['<partNotSaved>']);
  });

  it('keeps a stderr heading inside stdout in the stdout section', () => {
    const { text, outcome } = commandResult('a\n\nstderr:\nb', 'c', 1);
    const sections = commandOutputSections(text, outcome);
    expect(texts(sections.stdout)).toEqual(['a', '', 'stderr:', 'b']);
    expect(texts(sections.stderr)).toEqual(['c']);
  });

  it('counts the recovery notice in front of the sections', () => {
    const { text, outcome } = commandResult('', 'execution error: Not authorized\nline two', 1, 'Abu blocked control of Mail.\n\nAllow it in settings.');
    const sections = commandOutputSections(text, outcome);
    expect(sections.stdout).toBeNull();
    expect(texts(sections.stderr)).toEqual(['execution error: Not authorized', 'line two']);
  });

  it('strips ANSI sequences after cutting', () => {
    const { text, outcome } = commandResult('\u001b[31mred\u001b[0m', 'plain', 1);
    expect(outcome.stdout).toEqual([8, 8 + '\u001b[31mred\u001b[0m'.length]);
    const sections = commandOutputSections(text, outcome);
    expect(texts(sections.stdout)).toEqual(['red']);
    expect(texts(sections.stderr)).toEqual(['plain']);
  });

  it('turns the command cut note into its note row', () => {
    const { text, outcome } = commandResult(`first\nsecond\n${COMMAND_OUTPUT_CUT_NOTE}`, '', 0);
    const sections = commandOutputSections(text, outcome);
    expect(sections.stdout).toEqual([
      { kind: 'text', text: 'first' },
      { kind: 'text', text: 'second' },
      { kind: 'note', note: 'restNotKept' },
    ]);
  });

  it('puts the not-saved note in the section the storage budget cut', () => {
    const { text: full, outcome } = commandResult(`one\ntwo\n${'three '.repeat(40)}`, 'late error', 1);
    const kept = full.slice(0, full.indexOf('two') + 'two'.length);
    const text = `${kept}\n\n${DURABLE_RESULT_OMITTED_NOTE}`;
    expect(outcome.stderr![0]).toBeGreaterThan(text.length);
    const sections = commandOutputSections(text, outcome);
    expect(sections.stdout).toEqual([
      { kind: 'text', text: 'one' },
      { kind: 'text', text: 'two' },
      { kind: 'note', note: 'partNotSaved' },
    ]);
    expect(sections.stderr).toEqual([{ kind: 'note', note: 'partNotSaved' }]);
    expect(sections.whole).toBeNull();
  });

  it('treats a section that starts inside the storage note as not saved', () => {
    const { text: full, outcome } = commandResult('alpha\nbeta', 'gamma', 1);
    const kept = full.slice(0, outcome.stderr![0] - 4);
    const text = `${kept}\n\n${DURABLE_RESULT_OMITTED_NOTE}`;
    expect(outcome.stderr![0]).toBeGreaterThanOrEqual(kept.length);
    expect(outcome.stderr![0]).toBeLessThanOrEqual(text.length);
    const sections = commandOutputSections(text, outcome);
    expect(sections.stderr).toEqual([{ kind: 'note', note: 'partNotSaved' }]);
    expect(sections.stdout).toEqual([
      { kind: 'text', text: 'alpha' },
      { kind: 'text', text: 'beta' },
    ]);
    const rows = [...sections.stdout!, ...sections.stderr!];
    expect(rows.some((row) => row.kind === 'text' && DURABLE_RESULT_OMITTED_NOTE.includes(row.text) && row.text !== '')).toBe(false);
  });

  it("turns each section's omission line into its note row", () => {
    const stdout = ['out 1', 'out 2', `\n${linesOmittedMarker(40)}\n`, 'out 43'].join('\n');
    const stderr = ['err 1', `\n${linesOmittedMarker(7)}\n`, 'err 9', 'err 10'].join('\n');
    const { text, outcome } = commandResult(stdout, stderr, 1);
    const sections = commandOutputSections(text, outcome);
    expect(sections.stdout).toEqual([
      { kind: 'text', text: 'out 1' },
      { kind: 'text', text: 'out 2' },
      { kind: 'note', note: 'linesNotRead', count: 40 },
      { kind: 'text', text: 'out 43' },
    ]);
    expect(sections.stderr).toEqual([
      { kind: 'text', text: 'err 1' },
      { kind: 'note', note: 'linesNotRead', count: 7 },
      { kind: 'text', text: 'err 9' },
      { kind: 'text', text: 'err 10' },
    ]);
  });

  it('shows the whole text without a record', () => {
    const text = 'stdout:\n\u001b[1mbold\u001b[0m\n\nexit code: 0';
    const sections = commandOutputSections(text, undefined);
    expect(texts(sections.whole)).toEqual(['stdout:', 'bold', '', 'exit code: 0']);
    expect(sections.stdout).toBeNull();
    expect(sections.stderr).toBeNull();
  });
});
