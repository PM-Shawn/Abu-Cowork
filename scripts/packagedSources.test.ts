import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { minimatch } from 'minimatch';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const root = path.resolve(__dirname, '..');
const { files } = parse(readFileSync(path.join(root, 'electron-builder.yml'), 'utf8')) as { files: string[] };

/** electron-builder reads the list in order: the last pattern that matches a file decides. */
function packaged(file: string): boolean {
  return files.reduce((included, pattern) => {
    const excludes = pattern.startsWith('!');
    return minimatch(file, excludes ? pattern.slice(1) : pattern, { dot: true }) ? !excludes : included;
  }, false);
}

const relativeTo = (from: string, target: string) => path.relative(root, path.resolve(root, path.dirname(from), target)).split(path.sep).join('/');

/** The product sources the main process loads as they are, with what each of them imports at run time. */
function sourcesOfMain(): string[] {
  const found = new Set<string>();
  const waiting = globSync('electron/**/*.cjs', { cwd: root, exclude: ['electron/generated/**', '**/*.test.cjs', 'electron/*-runtime/**'] })
    .flatMap(file => {
      const from = file.split(path.sep).join('/');
      return [...readFileSync(path.join(root, file), 'utf8').matchAll(/require\('((?:\.\.\/)+src\/[^']+\.ts)'\)/gu)].map(match => relativeTo(from, match[1]));
    });
  for (let file = waiting.pop(); file; file = waiting.pop()) {
    if (found.has(file)) continue;
    found.add(file);
    const imports = readFileSync(path.join(root, file), 'utf8').matchAll(/^(?:import|export)\s+(?!type\b)[^;]*?from '(\.[^']+)';/gmu);
    for (const match of imports) waiting.push(relativeTo(file, match[1]));
  }
  return [...found].sort();
}

describe('product sources in the installed app', () => {
  it('packages every TypeScript source the main process loads', () => {
    const sources = sourcesOfMain();
    expect(sources).toEqual(expect.arrayContaining(['src/core/cloud/attachments.ts', 'src/core/cloud/pendingOps.ts', 'src/core/cloud/operations.ts']));
    expect(sources.filter(file => !packaged(file))).toEqual([]);
  });
});
