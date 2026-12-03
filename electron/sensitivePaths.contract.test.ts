/**
 * One list of credential locations, three readers.
 *
 * `src/core/tools/sensitivePaths.json` feeds the tool path checks
 * (pathSafety.ts), the macOS sandbox's read-deny list (commandHost.cjs) and
 * the preview server's blocked names and home locations (previewServer.cjs).
 * These cases fail the day one reader goes back to a list of its own, and they
 * read the generated sandbox profile as text: what Seatbelt is given is what
 * is asserted.
 */
import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import lists from '../src/core/tools/sensitivePaths.json';

const require_ = createRequire(import.meta.url);
const { SENSITIVE_READ_PATHS, SENSITIVE_READ_EXCEPTIONS, generateSeatbeltProfile } = require_('./commandHost.cjs') as {
  SENSITIVE_READ_PATHS: string[];
  SENSITIVE_READ_EXCEPTIONS: Array<{ within: string; readable: string }>;
  generateSeatbeltProfile: (cwd: string | undefined, extra: string[], home: string, proxyPort?: number) => string;
};
const { isBlocked, isBlockedHomeLocation } = require_('./previewServer.cjs') as {
  isBlocked: (target: string, root: string, home?: string, platform?: string) => boolean;
  isBlockedHomeLocation: (target: string, home: string, platform?: string) => boolean;
};
const { readExceptionRegexSource } = require_('./sensitivePaths.cjs') as {
  readExceptionRegexSource: (home: string, readable: string) => string;
};

const HOME = '/Users/tester';
const CONTAINER = `${HOME}/Library/Containers/com.tencent.xinWeChat`;
const ACCOUNT = `${CONTAINER}/Data/Documents/xwechat_files/wxid_abc123_1f2e`;
const RECEIVED = `${ACCOUNT}/msg/file`;
const profileLines = (home = HOME) => generateSeatbeltProfile('/tmp/work', [], home, undefined).split('\n');
const denyLine = (home: string, relative: string) => `(deny file-read* (subpath "${home}/${relative}"))`;

describe('sensitive path list', () => {
  it('closes every credential location in the macOS sandbox, not a subset', () => {
    const missing = [...lists.credentials.all, ...lists.credentials.mac].filter((p) => !SENSITIVE_READ_PATHS.includes(p));
    expect(missing).toEqual([]);
  });

  it('keeps the sandbox free of files that ordinary commands read (.gitconfig, shell rc files)', () => {
    const startup = [...lists.startupConfigs.all, ...lists.startupConfigs.mac];
    expect(SENSITIVE_READ_PATHS.filter((p) => startup.includes(p))).toEqual([]);
  });

  it('blocks every single-name credential entry as a preview path segment', () => {
    const root = path.join('/srv', 'site');
    const names = lists.credentials.all.filter((p) => !p.includes('/'));
    expect(names.length).toBeGreaterThan(5);
    for (const name of names) expect(isBlocked(path.join(root, name, 'x'), root, HOME), name).toBe(true);
  });

  it('still serves ordinary files', () => {
    expect(isBlocked('/srv/site/index.html', '/srv/site', HOME)).toBe(false);
    expect(isBlocked(`${HOME}/site/index.html`, `${HOME}/site`, HOME)).toBe(false);
  });
});

describe('Docker and the GitHub CLI: the credential files, not the whole folder', () => {
  const credentialFiles = [
    '.docker/config.json',
    '.docker/contexts/tls',
    '.docker/machine',
    '.docker/.token_seed',
    '.config/gh/hosts.yml',
  ];

  it('writes the five deny rules into the sandbox profile', () => {
    const lines = profileLines();
    for (const relative of credentialFiles) expect(lines, relative).toContain(denyLine(HOME, relative));
  });

  it('does not deny the whole of ~/.docker or ~/.config/gh, nor anything else inside them', () => {
    const lines = profileLines();
    expect(lines).not.toContain(denyLine(HOME, '.docker'));
    expect(lines).not.toContain(denyLine(HOME, '.config/gh'));
    expect(lines).not.toContain(denyLine(HOME, '.config'));
    const inside = lines.filter((line) => line.includes(`"${HOME}/.docker`) || line.includes(`"${HOME}/.config/gh`));
    expect(inside).toEqual(credentialFiles.map((relative) => denyLine(HOME, relative)));
  });

  it('gives the preview server the same narrowing under the home folder', () => {
    for (const relative of [
      '.docker/config.json', '.docker/contexts/tls/abc/docker/key.pem', '.docker/machine/machines/x/id', '.config/gh/hosts.yml',
    ]) {
      expect(isBlockedHomeLocation(`${HOME}/${relative}`, HOME, 'darwin'), relative).toBe(true);
    }
    for (const relative of ['.docker/contexts/meta/abc/meta.json', '.docker/cli-plugins/docker-compose', '.config/gh/config.yml']) {
      expect(isBlockedHomeLocation(`${HOME}/${relative}`, HOME, 'darwin'), relative).toBe(false);
    }
  });
});

describe('the files received in WeChat for Mac stay readable inside the closed container', () => {
  const allowSource = `^/Users/tester/Library/Containers/com\\.tencent\\.xinWeChat/Data/Documents/xwechat_files/[^/]+/msg/file(/.*)?$`;

  it('lists the exception in the shared file, for a location the list closes', () => {
    expect(SENSITIVE_READ_EXCEPTIONS).toEqual(lists.readExceptions.mac);
    expect(SENSITIVE_READ_EXCEPTIONS).toEqual([{
      within: 'Library/Containers/com.tencent.xinWeChat',
      readable: 'Library/Containers/com.tencent.xinWeChat/Data/Documents/xwechat_files/*/msg/file',
    }]);
    for (const exception of [...lists.readExceptions.mac, ...lists.readExceptions.win] as Array<{ within: string; readable: string }>) {
      expect(SENSITIVE_READ_PATHS).toContain(exception.within);
      expect(exception.readable.startsWith(`${exception.within}/`)).toBe(true);
    }
  });

  it('allows the folder by an anchored regex on the line right after the container is denied', () => {
    const lines = profileLines();
    const deny = lines.indexOf(denyLine(HOME, 'Library/Containers/com.tencent.xinWeChat'));
    expect(deny).toBeGreaterThan(-1);
    expect(lines[deny + 1]).toBe(`(allow file-read* (regex #"${allowSource}"))`);
    // The one read allowance below the blanket one: nothing else is opened again.
    expect(lines.filter((line) => line.startsWith('(allow file-read*'))).toEqual(['(allow file-read*)', lines[deny + 1]]);
    // The group container has no readable folder.
    const group = lines.indexOf(denyLine(HOME, 'Library/Group Containers/5A4RE8SF68.com.tencent.xinWeChat'));
    expect(lines[group + 1].startsWith('(allow')).toBe(false);
  });

  it('matches the received files and nothing else in the container', () => {
    expect(readExceptionRegexSource(HOME, lists.readExceptions.mac[0].readable)).toBe(allowSource);
    const allowed = new RegExp(allowSource);
    for (const target of [RECEIVED, `${RECEIVED}/a.pdf`, `${RECEIVED}/2026-11/合同 终稿.docx`]) {
      expect(allowed.test(target), target).toBe(true);
    }
    for (const target of [
      CONTAINER,
      `${CONTAINER}/Data/Documents/xwechat_files`,
      ACCOUNT,
      `${ACCOUNT}/msg`,
      `${ACCOUNT}/msg/filex/a.pdf`,
      `${ACCOUNT}/msg/file.bak`,
      `${ACCOUNT}/msg/attach/a.dat`,
      `${ACCOUNT}/msg/video/2026-11/a.mp4`,
      `${ACCOUNT}/db_storage/message/message_0.db`,
      `${ACCOUNT}/config/x`,
      `${CONTAINER}/Data/Documents/xwechat_files/all_users/config/global_config`,
      `${CONTAINER}/Data/Documents/xwechat_files/msg/file/a.pdf`,
      `${CONTAINER}/Data/Documents/xwechat_files/a/b/msg/file/a.pdf`,
      `/tmp${RECEIVED}/a.pdf`,
      `/Users/testerX/Library/Containers/comXtencentXxinWeChat/Data/Documents/xwechat_files/w/msg/file/a.pdf`,
    ]) {
      expect(allowed.test(target), target).toBe(false);
    }
  });

  it('matches every character of the home path literally', () => {
    const source = readExceptionRegexSource('/Users/a.b (c)+[d]', 'x.y/*/z');
    expect(source).toBe('^/Users/a\\.b \\(c\\)\\+\\[d\\]/x\\.y/[^/]+/z(/.*)?$');
    expect(new RegExp(source).test('/Users/a.b (c)+[d]/x.y/one/z/file')).toBe(true);
    expect(new RegExp(source).test('/Users/aXb (c)+[d]/x.y/one/z/file')).toBe(false);
    expect(new RegExp(source).test('/Users/a.b (c)+[d]/xQy/one/z/file')).toBe(false);
    expect(readExceptionRegexSource('/Users/tester/', 'a')).toBe('^/Users/tester/a(/.*)?$');
  });

  it('refuses a home path that cannot be written inside a regex literal, so no half-open rule is generated', () => {
    expect(() => readExceptionRegexSource('/Users/a"b', 'x')).toThrow('cannot be written in a sandbox rule');
    expect(() => generateSeatbeltProfile('/tmp/work', [], '/Users/a"b', undefined)).toThrow('cannot be written in a sandbox rule');
  });

  it('serves a received file through the preview server and nothing else from the container', () => {
    expect(isBlocked(`${RECEIVED}/2026-11/report.html`, RECEIVED, HOME, 'darwin')).toBe(false);
    expect(isBlocked(`${RECEIVED}/2026-11/report.html`, HOME, HOME, 'darwin')).toBe(false);
    // Compared without case on macOS, as the file system opens it.
    expect(isBlockedHomeLocation(`${HOME}/library/containers/com.tencent.xinwechat/Data/Documents/xwechat_files/w/msg/file/a.html`, HOME, 'darwin')).toBe(false);
    for (const target of [
      `${ACCOUNT}/db_storage/message/message_0.db`,
      `${ACCOUNT}/msg/attach/a.dat`,
      `${ACCOUNT}/msg/video/a.mp4`,
      `${CONTAINER}/Data/Documents/xwechat_files/all_users/config/global_config`,
      `${HOME}/Library/Group Containers/5A4RE8SF68.com.tencent.xinWeChat/x`,
      `${HOME}/LIBRARY/Containers/com.tencent.xinWeChat/Data/x`,
    ]) {
      // Blocked whether the served root is home or a folder inside the container.
      expect(isBlocked(target, HOME, HOME, 'darwin'), target).toBe(true);
      expect(isBlocked(target, ACCOUNT, HOME, 'darwin'), target).toBe(true);
    }
    // A name rule still applies to a received file.
    expect(isBlocked(`${RECEIVED}/.env`, RECEIVED, HOME, 'darwin')).toBe(true);
    expect(isBlocked(`${RECEIVED}/server.pem`, RECEIVED, HOME, 'darwin')).toBe(true);
  });

  it('keeps an editor data folder closed to the preview server, settings.json included', () => {
    for (const relative of [
      'Library/Application Support/Code/User/settings.json',
      'Library/Application Support/Cursor/User/settings.json',
      'Library/Application Support/Code/User/History/-1a2b/Xy9z.html',
    ]) {
      expect(isBlockedHomeLocation(`${HOME}/${relative}`, HOME, 'darwin'), relative).toBe(true);
    }
    const lines = profileLines();
    expect(lines).toContain(denyLine(HOME, 'Library/Application Support/Code'));
    expect(lines[lines.indexOf(denyLine(HOME, 'Library/Application Support/Code')) + 1].startsWith('(allow')).toBe(false);
  });
});
