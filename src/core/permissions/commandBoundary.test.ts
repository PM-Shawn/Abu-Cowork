import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  analyzeCommandBoundary,
  resolveFullNoWorkspaceCommandWriteTargets,
} from './commandBoundary';
import { allWorkingDirectories, commandWritableDirectories } from './workingDirs';
import { useWorkspaceStore } from '../../stores/workspaceStore';
import {
  authorizeWorkspace,
  createAuthorizationScope,
  disposeAuthorizationScope,
  revokeWorkspace,
  scopedAuthorizeWorkspace,
} from '../tools/pathSafety';

const WS = '/Users/test/project';
const HOME = '/Users/test';
const GLOBAL_EXTRA = '/Users/test/global-extra';
const SCOPED_WS = '/Users/test/scoped-project';

describe('commandBoundary', () => {
  beforeEach(() => {
    authorizeWorkspace(WS);
    useWorkspaceStore.setState({ currentPath: null });
  });
  afterEach(() => {
    revokeWorkspace(WS);
    useWorkspaceStore.setState({ currentPath: null });
  });

  describe('inside the working set', () => {
    it('relative redirect resolves inside cwd', async () => {
      expect(await analyzeCommandBoundary('echo hi > out.txt', WS, HOME)).toBe('inside');
    });
    it('cp to relative dest inside workspace', async () => {
      expect(await analyzeCommandBoundary('cp a.txt sub/b.txt', WS, HOME)).toBe('inside');
    });
    it('write to /tmp is always inside', async () => {
      expect(await analyzeCommandBoundary('echo hi > /tmp/scratch.txt', WS, HOME)).toBe('inside');
    });
  });

  describe('outside the working set', () => {
    it('redirect to home dir outside workspace', async () => {
      expect(await analyzeCommandBoundary('echo data > ~/Desktop/leak.txt', WS, HOME)).toBe('outside');
    });
    it('cp destination outside workspace', async () => {
      expect(await analyzeCommandBoundary('cp a.txt ~/Desktop/b.txt', WS, HOME)).toBe('outside');
    });
    it('mv to a parent dir outside workspace', async () => {
      expect(await analyzeCommandBoundary('mv x.txt ../elsewhere/y.txt', WS, HOME)).toBe('outside');
    });
    it('tee to an absolute system path', async () => {
      expect(await analyzeCommandBoundary('tee /etc/evil.conf', WS, HOME)).toBe('outside');
    });

    it('scoped runs do not treat globally authorized extra directories as inside', async () => {
      const scopeId = createAuthorizationScope();
      authorizeWorkspace(GLOBAL_EXTRA, ['read', 'write']);
      scopedAuthorizeWorkspace(scopeId, WS, ['read', 'write']);

      try {
        expect(await analyzeCommandBoundary(`echo data > ${GLOBAL_EXTRA}/out.txt`, WS, HOME, scopeId)).toBe('outside');
        expect(await analyzeCommandBoundary(`echo data > ${GLOBAL_EXTRA}/out.txt`, WS, HOME)).toBe('inside');
      } finally {
        disposeAuthorizationScope(scopeId);
        revokeWorkspace(GLOBAL_EXTRA);
      }
    });

    it('scoped runs do not inherit the ambient workspace store currentPath', async () => {
      const scopeId = createAuthorizationScope();
      useWorkspaceStore.setState({ currentPath: WS });
      scopedAuthorizeWorkspace(scopeId, SCOPED_WS, ['read', 'write']);

      try {
        expect(allWorkingDirectories(scopeId)).not.toContain(WS);
        expect(await analyzeCommandBoundary('echo hi > out.txt', WS, HOME, scopeId)).toBe('outside');
        expect(await analyzeCommandBoundary('echo hi > out.txt', WS, HOME)).toBe('inside');
      } finally {
        disposeAuthorizationScope(scopeId);
      }
    });

    it('does not treat a folder granted for reading as a place a command may write', async () => {
      const READ_ONLY = '/Users/test/Documents';
      authorizeWorkspace(READ_ONLY, ['read']);
      try {
        expect(await analyzeCommandBoundary('echo draft > ~/Documents/notes.txt', WS, HOME)).toBe('outside');
        expect(await analyzeCommandBoundary('cp report.pdf ~/Documents/report.pdf', WS, HOME)).toBe('outside');
        // A relative target with the read-only folder as the cwd is outside too.
        expect(await analyzeCommandBoundary('echo draft > notes.txt', READ_ONLY, HOME)).toBe('outside');
        authorizeWorkspace(READ_ONLY, ['read', 'write']);
        expect(await analyzeCommandBoundary('echo draft > ~/Documents/notes.txt', WS, HOME)).toBe('inside');
      } finally {
        revokeWorkspace(READ_ONLY);
      }
    });

    it('does not take the home folder, picked as the workspace, for a place a command may write', async () => {
      // The test home (src/test/setup.ts).
      const USER_HOME = '/Users/testuser';
      useWorkspaceStore.setState({ currentPath: USER_HOME });
      authorizeWorkspace(USER_HOME, ['read', 'write']);
      try {
        expect(await commandWritableDirectories()).not.toContain(USER_HOME);
        expect(await analyzeCommandBoundary('echo x > ~/Documents/a.txt', USER_HOME, USER_HOME)).toBe('outside');
        expect(await analyzeCommandBoundary('echo x > notes.txt', USER_HOME, USER_HOME)).toBe('outside');
        useWorkspaceStore.setState({ currentPath: '/Users' });
        expect(await analyzeCommandBoundary('echo x > /Users/testuser/notes.txt', USER_HOME, USER_HOME)).toBe('outside');
        // A folder inside home granted for writing still is one.
        authorizeWorkspace(`${USER_HOME}/Documents`, ['read', 'write']);
        expect(await analyzeCommandBoundary('echo x > ~/Documents/a.txt', USER_HOME, USER_HOME)).toBe('inside');
      } finally {
        revokeWorkspace(USER_HOME);
        revokeWorkspace(`${USER_HOME}/Documents`);
      }
    });

    it('keeps the selected workspace a place a command may write', async () => {
      const SELECTED = '/Users/test/selected';
      useWorkspaceStore.setState({ currentPath: SELECTED });
      expect(await analyzeCommandBoundary('echo hi > out.txt', SELECTED, HOME)).toBe('inside');
    });

    it('scoped write detection does not treat read-only scope directories as writable', async () => {
      const scopeId = createAuthorizationScope();
      scopedAuthorizeWorkspace(scopeId, WS, ['read']);

      try {
        expect(await analyzeCommandBoundary('echo hi > out.txt', WS, HOME, scopeId)).toBe('outside');
      } finally {
        disposeAuthorizationScope(scopeId);
      }
    });
  });

  describe('unknown (conservative — no extra prompt)', () => {
    it('commands with no write target', async () => {
      expect(await analyzeCommandBoundary('echo hello', WS, HOME)).toBe('unknown');
      expect(await analyzeCommandBoundary('npm run build', WS, HOME)).toBe('unknown');
    });
    it('relative write target with no cwd cannot be resolved', async () => {
      expect(await analyzeCommandBoundary('echo hi > out.txt', undefined, HOME)).toBe('unknown');
    });
    it('does not treat 2>&1 as a file redirect', async () => {
      expect(await analyzeCommandBoundary('make 2>&1', WS, HOME)).toBe('unknown');
    });
    it('keeps touch and mkdir outside the shared standard/smart boundary parser', async () => {
      expect(await analyzeCommandBoundary('touch ~/Desktop/out.txt', WS, HOME)).toBe('unknown');
      expect(await analyzeCommandBoundary('mkdir ~/Desktop/out', WS, HOME)).toBe('unknown');
    });
  });

  describe('full no-workspace hard-floor targets', () => {
    it('checks every compound segment without changing the shared boundary parser', () => {
      expect(resolveFullNoWorkspaceCommandWriteTargets(
        'touch ~ && touch ~/.AbU/mcp/config.json',
        undefined,
        HOME,
      )).toEqual(expect.arrayContaining([HOME, `${HOME}/.AbU/mcp/config.json`]));
    });

    it.each([
      'New-Item -Path "$HOME/.AbU/mcp/config.json" -ItemType File',
      'Set-Content -LiteralPath "$env:USERPROFILE/.ABU/mcp/config.json" -Value x',
    ])('resolves direct PowerShell self-managed targets: %s', (command) => {
      const targets = resolveFullNoWorkspaceCommandWriteTargets(command, undefined, HOME);
      expect(targets.some((target) => (
        target.toLowerCase() === `${HOME}/.abu/mcp/config.json`.toLowerCase()
      ))).toBe(true);
    });

    it.each([
      ['Set-Content -Path "$HOME/.ssh/authorized_keys" -Value x', `${HOME}/.ssh/authorized_keys`],
      ['Set-Content -Path "$HOME/tmp/../.AbU/mcp/config.json" -Value x', `${HOME}/.AbU/mcp/config.json`],
      ['Set-Content -Path "$env:APPDATA/Abu/config.json" -Value x', `${HOME}/AppData/Roaming/Abu/config.json`],
      ['cmd /c echo x > %USERPROFILE%\\.ssh\\authorized_keys', `${HOME}/.ssh/authorized_keys`],
    ])('expands direct shell environment paths before normalization: %s', (command, expected) => {
      expect(resolveFullNoWorkspaceCommandWriteTargets(command, undefined, HOME)).toContain(expected);
    });
  });
});
