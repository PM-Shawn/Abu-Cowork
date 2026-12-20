import { charsOmittedMarker, linesOmittedMarker } from '@/core/context/truncation';

/**
 * Cuts that a cloud run applies to command output and web responses inside the tool, so the
 * positions a tool records stay valid in its result. A result too long for the conversation is
 * saved in the server's data folder, which read_file of a task cannot open, so these two tools
 * keep their output to what the model reads in the result itself.
 */
interface OutputRule {
  headLines: number;
  tailLines: number;
  maxChars: number;
}

/** run_command's stdout and stderr together. */
export const COMMAND_OUTPUT_RULE: OutputRule = { headLines: 150, tailLines: 30, maxChars: 15000 };

/** http_fetch's response body. */
export const HTTP_FETCH_RULE: OutputRule = { headLines: 0, tailLines: 0, maxChars: 3500 };

function cutChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const tailChars = Math.min(500, Math.floor(maxChars * 0.15));
  // 50 characters stay free for the omission line.
  const headChars = maxChars - tailChars - 50;
  const omitted = text.length - headChars - tailChars;
  return `${text.slice(0, headChars)}\n\n${charsOmittedMarker(omitted)}\n\n${text.slice(-tailChars)}`;
}

/** Head and tail lines, then head and tail characters. */
export function boundText(text: string, rule: OutputRule): string {
  if (text.length <= rule.maxChars) return text;
  const lines = text.split('\n');
  if (rule.headLines > 0 && lines.length > rule.headLines + rule.tailLines + 1) {
    const tail = rule.tailLines > 0 ? lines.slice(-rule.tailLines) : [];
    const omitted = lines.length - rule.headLines - rule.tailLines;
    return cutChars([...lines.slice(0, rule.headLines), `\n${linesOmittedMarker(omitted)}\n`, ...tail].join('\n'), rule.maxChars);
  }
  return cutChars(text, rule.maxChars);
}

/** Each stream is cut on its own; when both have text, stderr gets at most half of the budget. */
export function boundCommandOutput(stdout: string, stderr: string): { stdout: string; stderr: string } {
  const rule = COMMAND_OUTPUT_RULE;
  if (stdout && stderr) {
    const boundedStderr = boundText(stderr, {
      headLines: Math.floor(rule.headLines / 2), tailLines: Math.floor(rule.tailLines / 2), maxChars: Math.floor(rule.maxChars / 2),
    });
    return { stdout: boundText(stdout, { ...rule, maxChars: rule.maxChars - boundedStderr.length }), stderr: boundedStderr };
  }
  return { stdout: stdout ? boundText(stdout, rule) : '', stderr: stderr ? boundText(stderr, rule) : '' };
}

/** A response body that starts at `start` in the result, cut so the whole result fits the rule. */
export function boundFetchBody(body: string, start: number): string {
  return boundText(body, { ...HTTP_FETCH_RULE, maxChars: HTTP_FETCH_RULE.maxChars - start });
}
