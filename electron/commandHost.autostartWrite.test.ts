/**
 * The macOS command sandbox never lets a command write an autostart place,
 * whatever the working folder or a write grant covers: the profile denies
 * every place of `autostartPlaces.json` after its allow rules (a later rule
 * wins in SBPL). The profile is read as text: what Seatbelt is given is what
 * is asserted; `sandbox-exec` is not run here.
 */
import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import places from '../src/core/tools/autostartPlaces.json';

const require_ = createRequire(import.meta.url);
const { generateSeatbeltProfile } = require_('./commandHost.cjs') as {
  generateSeatbeltProfile: (cwd: string | undefined, extra: string[], home: string, proxyPort?: number) => string;
};

const HOME = '/Users/tester';
const PLACES = [
  ...[...places.homeMac, ...places.loginScripts].map((place) => `${HOME}/${place}`),
  '/Library/LaunchAgents',
  '/Library/LaunchDaemons',
];

/** The index of each `file-write*` rule, by kind and path. */
function writeRules(profile: string): Array<{ kind: 'allow' | 'deny'; path: string; line: number }> {
  return profile.split('\n').flatMap((text, line) => {
    const match = /^\((allow|deny) file-write\* \(subpath "(.*)"\)\)$/.exec(text);
    return match ? [{ kind: match[1] as 'allow' | 'deny', path: match[2], line }] : [];
  });
}

describe('Seatbelt profile · autostart places', () => {
  it.each([
    ['the working folder is ~/Library', `${HOME}/Library`, []],
    ['a write grant covers ~/.config', `${HOME}/proj`, [`${HOME}/.config`]],
    ['the working folder is a launch folder itself', `${HOME}/Library/LaunchAgents`, []],
    ['the workspace is /Library', `${HOME}/proj`, ['/Library']],
  ])('denies every autostart place after the last allow when %s', (_case, cwd, extra) => {
    const rules = writeRules(generateSeatbeltProfile(cwd, extra, HOME));
    const lastAllow = Math.max(...rules.filter((rule) => rule.kind === 'allow').map((rule) => rule.line));
    for (const place of PLACES) {
      const deny = rules.find((rule) => rule.kind === 'deny' && rule.path === place);
      expect(deny, place).toBeDefined();
      expect(deny!.line, place).toBeGreaterThan(lastAllow);
    }
  });

  it('keeps the folders it allowed writable apart from the places', () => {
    const rules = writeRules(generateSeatbeltProfile(`${HOME}/Library`, [`${HOME}/.config`], HOME));
    expect(rules.filter((rule) => rule.kind === 'allow').map((rule) => rule.path)).toEqual(
      expect.arrayContaining([`${HOME}/Library`, `${HOME}/.config`]),
    );
    expect(rules.filter((rule) => rule.kind === 'deny').map((rule) => rule.path)).not.toContain(`${HOME}/Library`);
    expect(rules.filter((rule) => rule.kind === 'deny').map((rule) => rule.path)).not.toContain(`${HOME}/.config`);
  });

  it('leaves the Windows places out of the macOS profile', () => {
    const paths = writeRules(generateSeatbeltProfile(`${HOME}/proj`, [], HOME)).map((rule) => rule.path);
    expect(paths.some((path) => /Start Menu|ProgramData/.test(path))).toBe(false);
  });
});
