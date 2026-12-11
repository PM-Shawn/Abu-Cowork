// @vitest-environment node

/**
 * Contract test: the credential shapes the Electron main process strips are the
 * ones every other redactor reads. The main process cannot import the
 * TypeScript, so it requires a bundle generated from
 * src/utils/secretPatterns.ts; this fails when the tracked bundle is older than
 * its source, and it runs with the unit tests, so CI holds the two together.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as source from '../src/utils/secretPatterns';

const require_ = createRequire(import.meta.url);
const bundle = require_('./generated/secretPatterns.cjs') as typeof source;

// Resolved from this file's own location, whatever directory vitest was started from.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

describe('electron/generated/secretPatterns.cjs ↔ src/utils/secretPatterns.ts', () => {
  it('the tracked bundle matches a fresh build', () => {
    const stdout = execFileSync(process.execPath, [join(ROOT, 'scripts/gen-secret-patterns.mjs'), '--check'], {
      cwd: ROOT,
      stdio: 'pipe',
      encoding: 'utf8',
    });
    // A run that compared nothing prints nothing and also exits 0.
    expect(stdout).toContain('is up to date');
  });

  it('holds the same patterns, in the same order', () => {
    expect(bundle.TRACE_SECRET_PATTERNS.map(String)).toEqual(source.TRACE_SECRET_PATTERNS.map(String));
  });

  it.each([
    'key sk-abcdefghijkl end',
    'Authorization: Bearer abcdefgh',
    'jwt eyJabcdefgh.eyJabcdefgh.abcdefgh end',
    'password=hunter2',
    'desk-lamp-12345678901234',
  ])('redacts %s as the source does', (text) => {
    expect(bundle.redactTraceSecrets(text)).toBe(source.redactTraceSecrets(text));
  });
});
