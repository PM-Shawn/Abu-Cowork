import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readTextFile, readDir, exists, lstat } from '@tauri-apps/plugin-fs';
import { homeDir, resolve } from '@tauri-apps/api/path';
import { SkillLoader } from './loader';
import { failures, withProjectFailure } from '@/test/projectMigration';
import { setSkillNamePolicy } from './skillNamePolicy';
import { projectKey } from '@/core/memdir/projectKey';
import { publishPluginActivation } from '../plugin/activationPolicy';
import { useEnterpriseStore } from '@/stores/enterpriseStore';
import type { EnterpriseBinding, EnterpriseConfigSnapshot } from '@/core/enterprise/types';

const mockReadTextFile = vi.mocked(readTextFile);
const mockReadDir = vi.mocked(readDir);
const mockExists = vi.mocked(exists);
const mockLstat = vi.mocked(lstat);
const mockHomeDir = vi.mocked(homeDir);
const mockResolve = vi.mocked(resolve);

const SKILL_TEMPLATE = (name: string) => `---
name: ${name}
description: Test skill ${name}
---

Body content for ${name}.
`;

describe('SkillLoader project keys', () => {
  const projectKey = 'cloud-folder-42';
  const workspace = '/mnt/task';
  const projectSkillDir = `/Users/testuser/.abu/projects/${projectKey}/skills`;

  it('loads skills and drafts by project key and retains workspace skill precedence', async () => {
    const workspaceSkillDir = `${workspace}/.abu/skills`;
    stubFs({
      [workspaceSkillDir]: ['shared'],
      [projectSkillDir]: ['shared', 'auto', 'drafts'],
      [`${projectSkillDir}/drafts`]: ['pending'],
    }, {
      [`${workspaceSkillDir}/shared/SKILL.md`]: SKILL_TEMPLATE('shared'),
      [`${projectSkillDir}/shared/SKILL.md`]: SKILL_TEMPLATE('shared'),
      [`${projectSkillDir}/auto/SKILL.md`]: SKILL_TEMPLATE('auto'),
      [`${projectSkillDir}/drafts/pending/SKILL.md`]: SKILL_TEMPLATE('pending'),
    });
    const loader = new SkillLoader();
    await loader.discoverSkills(workspace, projectKey);
    expect(loader.getSkill('shared')?.source).toBe('project');
    expect(loader.getSkill('auto')?.source).toBe('workspace-auto');
    expect(loader.getSkill('pending')?.source).toBe('draft');
    expect(loader.getCurrentWorkspace()).toBe(workspace);

    await loader.discoverSkills(null, projectKey);
    expect(loader.getSkill('shared')?.source).toBe('workspace-auto');
    expect(loader.getCurrentWorkspace()).toBeNull();

    await loader.discoverSkills(workspace);
    expect(loader.getSkill('shared')?.source).toBe('project');
    expect(loader.getSkill('auto')).toBeUndefined();
  });
});

describe('SkillLoader plugin component locations', () => {
  it('loads only recorded custom skills, retaining user precedence on name collisions', async () => {
    const home = '/home/plugin-a2-test';
    const root = `${home}/.abu/plugin-packages/official/weather/1.0.0`;
    mockHomeDir.mockResolvedValue(home);
    const files: Record<string, string> = {
      [`${home}/.abu/plugin-packages/installed.json`]: JSON.stringify([{
        key: 'weather@official', marketplace: 'official', name: 'weather', version: '1.0.0',
        componentLayoutVersion: 1, skillPaths: ['extras/review', 'skills/hello', '.'],
        contributed: { skills: ['review', 'hello', 'root-skill'], mcpServers: [], agents: [] },
      }]),
      [`${root}/extras/review/SKILL.md`]: SKILL_TEMPLATE('review'),
      [`${root}/skills/hello/SKILL.md`]: SKILL_TEMPLATE('hello'),
      [`${root}/skills/unapproved/SKILL.md`]: SKILL_TEMPLATE('unapproved'),
      [`${root}/SKILL.md`]: SKILL_TEMPLATE('root-skill'),
      [`${home}/.abu/skills/hello/SKILL.md`]: SKILL_TEMPLATE('hello'),
    };
    mockReadTextFile.mockImplementation(async path => {
      if (!(String(path) in files)) throw new Error('ENOENT');
      return files[String(path)];
    });
    mockExists.mockImplementation(async path => Object.keys(files).some(file => file === path || file.startsWith(`${path}/`)));
    mockReadDir.mockImplementation(async path => {
      const prefix = `${path}/`;
      return [...new Set(Object.keys(files).filter(file => file.startsWith(prefix)).map(file => file.slice(prefix.length).split('/')[0]))]
        .map(name => ({ name, isFile: `${prefix}${name}` in files, isDirectory: !(`${prefix}${name}` in files), isSymlink: false }));
    });
    mockLstat.mockImplementation(async path => ({ isSymlink: false, isFile: String(path) in files, isDirectory: !(String(path) in files) }) as never);
    const activation = { enabled: true, root, skillDirs: [root, `${root}/extras/review`, `${root}/skills/hello`], legacySkills: false, agentFiles: [], mcpServers: [] };
    publishPluginActivation({ 'weather@official': activation }, [], true);
    const loader = new SkillLoader();
    await loader.discoverSkills();
    expect(loader.getSkill('review')?.skillDir).toBe(`${root}/extras/review`);
    expect(loader.getSkill('root-skill')?.skillDir).toBe(root);
    expect(loader.getSkill('hello')?.source).toBe('user');
    expect(loader.getSkill('unapproved')).toBeUndefined();
    publishPluginActivation({ 'weather@official': { ...activation, enabled: false } }, [], true);
    expect(loader.getSkill('review')).toBeUndefined();
    expect(await loader.loadSkill('review')).toBeNull();
    expect(loader.findMatchingSkills('review')).toEqual([]);
    expect(loader.getAvailableSkills().map(s => s.name)).not.toContain('review');
    expect(loader.getAvailableSkills({ includeDisabledPlugins: true }).map(s => s.name)).toContain('review');
    // A disabled plugin's skills still claim their names, and so does the
    // plugin's `hello` the user's own shadows.
    expect(loader.getNameClaims()).toEqual(expect.arrayContaining([
      { name: 'review', source: 'plugin' },
      { name: 'hello', source: 'user' },
      { name: 'hello', source: 'plugin' },
    ]));
    expect(loader.getSkill('hello')?.source).toBe('user');
    mockReadTextFile.mockClear();
    expect(await loader.refreshSkill('review')).toBeUndefined();
    expect(await loader.listSupportingFiles('review')).toEqual([]);
    expect(await loader.loadSupportingFile('review', 'README.md')).toBeNull();
    expect(mockReadTextFile).not.toHaveBeenCalled();
  });
});

beforeEach(() => {
  vi.clearAllMocks();
  publishPluginActivation({}, [], true);
  mockHomeDir.mockResolvedValue('/Users/testuser');
  mockExists.mockResolvedValue(true);
  mockReadDir.mockResolvedValue([]);
  mockReadTextFile.mockRejectedValue(new Error('not found'));
  useEnterpriseStore.setState({ mode: { kind: 'personal' }, initialized: true });
});

const enterpriseBinding: EnterpriseBinding = {
  serverUrl: 'https://enterprise.example', orgId: 'org-1', orgName: 'Org',
  userId: 'user-1', userName: 'User', userEmail: 'user@example.com',
  deptId: null, roleId: null, accessToken: 'token', boundAt: '2026-08-05T00:00:00Z',
  llmEndpoint: null, llmVirtualKey: null, llmKeyExpiresAt: null,
};

const enterpriseConfig: EnterpriseConfigSnapshot = {
  brand: { name: 'Org', logoUrl: null, primaryColor: null }, defaultSoul: null,
  policyDefaults: {}, modules: ['skills', 'mcp', 'kb'], licenseStatus: 'valid',
  licenseExpiresAt: '2099-01-01T00:00:00Z',
  serverTime: '2026-08-05T00:00:00Z', fetchedAt: 1_700_000_000_000, // filler (TESTING.md §3)
};

/**
 * Set up a canned directory listing: when readDir is called with any
 * of the keys, return the given entries. Else return []. Any SKILL.md
 * content is looked up in `fileContents` keyed by absolute path.
 */
function stubFs(
  dirEntries: Record<string, string[]>,
  fileContents: Record<string, string>,
) {
  mockReadDir.mockImplementation(async (dir: string) => {
    const entries = dirEntries[dir] ?? [];
    return entries.map((name) => ({
      name,
      isDirectory: true,
      isFile: false,
      isSymlink: false,
    })) as Awaited<ReturnType<typeof readDir>>;
  });

  mockReadTextFile.mockImplementation(async (path: string) => {
    const content = fileContents[path];
    if (content === undefined) throw new Error('not found');
    return content;
  });

  // exists returns true for any path we've populated OR its parent dirs
  const liveDirs = new Set(Object.keys(dirEntries));
  mockExists.mockImplementation(async (path: string) => {
    return liveDirs.has(path) || Object.keys(fileContents).some((p) => p === path);
  });

  // The scan asks `lstat` whether a manifest is a real file of the skill's own
  // before reading it, so the virtual tree has to answer that too. The global
  // mock in src/test/setup.ts only says `{ isSymlink: false }`, which would
  // make every manifest look like a non-file.
  mockLstat.mockImplementation(async (path: string) => {
    if (path in fileContents) {
      return { isFile: true, isDirectory: false, isSymlink: false } as never;
    }
    if (liveDirs.has(path)) {
      return { isFile: false, isDirectory: true, isSymlink: false } as never;
    }
    throw new Error(`ENOENT: no such file or directory, lstat '${path}'`);
  });
}

describe('SkillLoader.discoverSkills · workspace awareness', () => {
  it('loads enterprise skills only while a live session authorizes the skills module', async () => {
    const enterpriseDir = '/Users/testuser/.abu/skills/enterprise';
    stubFs(
      { [enterpriseDir]: ['org-skill'] },
      { [`${enterpriseDir}/org-skill/SKILL.md`]: SKILL_TEMPLATE('org-skill') },
    );
    const loader = new SkillLoader();

    await loader.discoverSkills(null);
    expect(loader.has('org-skill')).toBe(false);

    useEnterpriseStore.setState({ mode: { kind: 'enterprise', binding: enterpriseBinding, config: enterpriseConfig } });
    await loader.discoverSkills(null);
    expect(loader.has('org-skill')).toBe(__ENTERPRISE_BUILD__);
    expect(loader.getSkill('org-skill')?.source).toBe(__ENTERPRISE_BUILD__ ? 'enterprise' : undefined);

    useEnterpriseStore.setState({
      mode: { kind: 'offline', binding: enterpriseBinding, lastConfig: enterpriseConfig, reason: 'license rejected' },
    });
    expect(loader.has('org-skill')).toBe(false);
    expect(loader.getSkill('org-skill')).toBeUndefined();
    expect(loader.getAvailableSkills().some(skill => skill.name === 'org-skill')).toBe(false);
    expect(loader.findMatchingSkills('org-skill')).toEqual([]);
  });

  // `description:` is third-party YAML with no schema behind it, so
  // `description: 42` and `description:\n  - a` are shapes this parser WILL
  // receive. Typed straight through as `(meta.description as string) ?? ''`
  // they reached the prompt renderer as a number/array, whose `.replace` does
  // not exist — one malformed installed SKILL.md then threw out of system
  // prompt assembly for the whole run.
  it('drops a non-string description instead of typing it as a string', async () => {
    stubFs(
      { '/Users/testuser/.abu/skills': ['numeric-desc', 'list-desc'] },
      {
        '/Users/testuser/.abu/skills/numeric-desc/SKILL.md':
          '---\nname: numeric-desc\ndescription: 42\n---\n\nBody.\n',
        '/Users/testuser/.abu/skills/list-desc/SKILL.md':
          '---\nname: list-desc\ndescription:\n  - one\n  - two\n---\n\nBody.\n',
      },
    );

    const loader = new SkillLoader();
    await loader.discoverSkills(null);

    expect(loader.getSkill('numeric-desc')?.description).toBe('');
    expect(loader.getSkill('list-desc')?.description).toBe('');
  });

  it('scans global dirs only when workspacePath is null', async () => {
    stubFs(
      {
        '/Users/testuser/.abu/skills': ['global-skill'],
      },
      {
        '/Users/testuser/.abu/skills/global-skill/SKILL.md': SKILL_TEMPLATE('global-skill'),
      },
    );

    const loader = new SkillLoader();
    const skills = await loader.discoverSkills(null);

    expect(skills.map((s) => s.name)).toContain('global-skill');
    expect(loader.getCurrentWorkspace()).toBeNull();
  });

  it('includes project preparation in the wait before a run reads the catalog', async () => {
    const loader = new SkillLoader();
    const workspace = '/work/合同';
    const auto = '/Users/testuser/.abu/projects/' + projectKey(workspace) + '/skills';
    stubFs({ [auto]: ['review'] }, { [auto + '/review/SKILL.md']: SKILL_TEMPLATE('review') });
    const scan = loader.discoverSkills(workspace);
    await loader.ready();
    const firstRequest = loader.getSkill('review');
    await scan;
    expect(firstRequest?.source).toBe('workspace-auto');
  });

  it('scans workspace + global dirs when workspacePath provided', async () => {
    const workspace = '/Users/testuser/projects/myapp';
    stubFs(
      {
        [`${workspace}/.abu/skills`]: ['project-skill'],
        '/Users/testuser/.abu/skills': ['global-skill'],
      },
      {
        [`${workspace}/.abu/skills/project-skill/SKILL.md`]: SKILL_TEMPLATE('project-skill'),
        '/Users/testuser/.abu/skills/global-skill/SKILL.md': SKILL_TEMPLATE('global-skill'),
      },
    );

    const loader = new SkillLoader();
    const skills = await loader.discoverSkills(workspace);
    const names = skills.map((s) => s.name);

    expect(names).toContain('project-skill');
    expect(names).toContain('global-skill');
    expect(loader.getCurrentWorkspace()).toBe(workspace);
  });

  it.each(failures)('loads global and workspace-local skills after a %s failure', async failure => {
    const workspace = '/work/blocked';
    const global = '/Users/testuser/.abu/skills';
    const local = workspace + '/.abu/skills';
    const auto = '/Users/testuser/.abu/projects/' + projectKey(workspace) + '/skills';
    stubFs({ [global]: ['global'], [local]: ['local'], [auto]: ['hidden'] }, {
      [global + '/global/SKILL.md']: SKILL_TEMPLATE('global'),
      [local + '/local/SKILL.md']: SKILL_TEMPLATE('local'),
      [auto + '/hidden/SKILL.md']: SKILL_TEMPLATE('hidden'),
    });
    await withProjectFailure(failure, workspace, async () => {
      const loader = new SkillLoader();
      await loader.discoverSkills(workspace);
      expect(loader.getSkill('global')?.source).toBe('user');
      expect(loader.getSkill('local')?.source).toBe('project');
      expect(loader.getSkill('hidden')).toBeUndefined();
      expect(mockReadDir.mock.calls.some(([path]) => String(path).startsWith(auto))).toBe(false);
    });
  });

  it('workspace-auto skills are discovered under ~/.abu/projects/<key>/skills', async () => {
    const workspace = '/Users/testuser/projects/myapp';
    const autoDir = `/Users/testuser/.abu/projects/${projectKey(workspace)}/skills`;
    stubFs(
      {
        [autoDir]: ['auto-skill'],
      },
      {
        [`${autoDir}/auto-skill/SKILL.md`]: SKILL_TEMPLATE('auto-skill'),
      },
    );

    const loader = new SkillLoader();
    await loader.discoverSkills(workspace);

    const all = loader.getAvailableSkills();
    const auto = all.find((s) => s.name === 'auto-skill');
    expect(auto).toBeDefined();
    expect(auto!.source).toBe('workspace-auto');
  });

  it('drafts are NOT in getAvailableSkills() by default (excluded from L0 index)', async () => {
    const workspace = '/Users/testuser/projects/myapp';
    const draftDir = `/Users/testuser/.abu/projects/${projectKey(workspace)}/skills/drafts`;
    stubFs(
      {
        [draftDir]: ['pending-skill'],
      },
      {
        [`${draftDir}/pending-skill/SKILL.md`]: SKILL_TEMPLATE('pending-skill'),
      },
    );

    const loader = new SkillLoader();
    await loader.discoverSkills(workspace);

    // Default: drafts hidden
    const defaultList = loader.getAvailableSkills();
    expect(defaultList.find((s) => s.name === 'pending-skill')).toBeUndefined();

    // Opt-in: drafts visible (for Settings UI)
    const withDrafts = loader.getAvailableSkills({ includeDrafts: true });
    expect(withDrafts.find((s) => s.name === 'pending-skill')).toBeDefined();

    // Full draft objects available for review UI
    const drafts = loader.getDraftSkills();
    expect(drafts).toHaveLength(1);
    expect(drafts[0].source).toBe('draft');
    expect(drafts[0].content).toContain('Body content for pending-skill');
  });

  it('first-win: workspace skill beats global with same name', async () => {
    const workspace = '/Users/testuser/projects/myapp';
    stubFs(
      {
        [`${workspace}/.abu/skills`]: ['shared-name'],
        '/Users/testuser/.abu/skills': ['shared-name'],
      },
      {
        [`${workspace}/.abu/skills/shared-name/SKILL.md`]:
          SKILL_TEMPLATE('shared-name').replace('Body content', 'WORKSPACE'),
        '/Users/testuser/.abu/skills/shared-name/SKILL.md':
          SKILL_TEMPLATE('shared-name').replace('Body content', 'GLOBAL'),
      },
    );

    const loader = new SkillLoader();
    await loader.discoverSkills(workspace);

    const shared = loader.getSkill('shared-name');
    expect(shared).toBeDefined();
    // Workspace version should win (project source, priority 1)
    expect(shared!.content).toContain('WORKSPACE');
    expect(shared!.source).toBe('project');
  });

  it('getNameClaims keeps every scanned skill, the ones first-win shadowed included', async () => {
    const workspace = '/Users/testuser/projects/myapp';
    const draftDir = `/Users/testuser/.abu/projects/${projectKey(workspace)}/skills/drafts`;
    stubFs(
      {
        [draftDir]: ['shared-name'],
        '/Users/testuser/.abu/skills': ['shared-name', 'Solo'],
      },
      {
        [`${draftDir}/shared-name/SKILL.md`]: SKILL_TEMPLATE('shared-name'),
        '/Users/testuser/.abu/skills/shared-name/SKILL.md': SKILL_TEMPLATE('shared-name'),
        '/Users/testuser/.abu/skills/Solo/SKILL.md': SKILL_TEMPLATE('Solo'),
      },
    );

    const loader = new SkillLoader();
    await loader.discoverSkills(workspace);

    // The draft wins the name, so the user skill under it is out of the map…
    expect(loader.getSkill('shared-name')?.source).toBe('draft');
    // …but not out of the claims.
    expect(loader.getNameClaims()).toEqual(expect.arrayContaining([
      { name: 'shared-name', source: 'draft' },
      { name: 'shared-name', source: 'user' },
      { name: 'Solo', source: 'user' },
    ]));

    // A re-scan starts over.
    stubFs({}, {});
    await loader.discoverSkills(workspace);
    expect(loader.getNameClaims()).toEqual([]);
  });

  it('switching workspace causes full re-scan', async () => {
    stubFs(
      {
        '/ws/a/.abu/skills': ['a-only'],
        '/ws/b/.abu/skills': ['b-only'],
      },
      {
        '/ws/a/.abu/skills/a-only/SKILL.md': SKILL_TEMPLATE('a-only'),
        '/ws/b/.abu/skills/b-only/SKILL.md': SKILL_TEMPLATE('b-only'),
      },
    );

    const loader = new SkillLoader();

    await loader.discoverSkills('/ws/a');
    expect(loader.has('a-only')).toBe(true);
    expect(loader.has('b-only')).toBe(false);

    await loader.discoverSkills('/ws/b');
    expect(loader.has('a-only')).toBe(false);
    expect(loader.has('b-only')).toBe(true);
    expect(loader.getCurrentWorkspace()).toBe('/ws/b');
  });
});

/**
 * These run against REAL temporary trees carrying REAL symlinks and a REAL
 * FIFO, driving the mocked `@tauri-apps/plugin-fs` surface through node's fs
 * exactly the way `electron/fsHost.cjs` does.
 *
 * Deliberately not the virtual tree above. Every hand-written entry in it says
 * `isSymlink: false`, which is precisely the blind spot that let this ship: a
 * dirent for a link reports `isDirectory: false` / `isFile: false` /
 * `isSymlink: true` whichever kind of thing it points at, and a FIFO reports
 * `isDirectory: false` / `isFile: false` / `isSymlink: false`. Only a real
 * dirent produces those combinations by itself.
 */

/** Point the mocked plugin-fs surface at the real filesystem. */
/** What the non-blocking read hands back where the real host would block. */
const BYTES_FROM_A_PIPE = 'BYTES-FROM-A-PIPE';

/** Every path `useRealFs`'s readTextFile was asked for, in call order. */
let readTextTargets: string[] = [];

function useRealFs() {
  readTextTargets = [];
  mockReadDir.mockImplementation(async (p: string | URL) =>
    readdirSync(String(p), { withFileTypes: true }).map((d) => ({
      name: d.name,
      isDirectory: d.isDirectory(),
      isFile: d.isFile(),
      isSymlink: d.isSymbolicLink(),
    })) as never,
  );
  // Both of these FOLLOW a symlink — what the privileged host does, and the
  // whole reason a link may not be treated as an ordinary entry.
  //
  // EXCEPT on a non-regular file: a faithful read of a writer-less pipe never
  // returns, so a regression would HANG this run rather than fail it (vitest's
  // own timeout cannot fire either — the blocked `readFileSync` stalls the
  // worker's event loop). Handing back recognisable bytes instead turns the
  // defect into an assertion, exactly as `useNonBlockingReads` does in
  // installer.test.ts and the `0xde 0xad` mock does in plugin/fsOps.test.ts.
  mockReadTextFile.mockImplementation(async (p: string | URL) => {
    readTextTargets.push(String(p));
    if (!lstatSync(String(p)).isFile()) return BYTES_FROM_A_PIPE as never;
    return readFileSync(String(p), 'utf8');
  });
  mockExists.mockImplementation(async (p: string | URL) => existsSync(String(p)));
  // `lstat` is the one call routed with `followFinalSymlink: false`, which is
  // exactly what an ownership question needs.
  mockLstat.mockImplementation(async (p: string | URL) => {
    const info = lstatSync(String(p));
    return {
      isFile: info.isFile(),
      isDirectory: info.isDirectory(),
      isSymlink: info.isSymbolicLink(),
    } as never;
  });
}

const OWNED_SKILL_MD = '---\nname: helper\ndescription: a skill\n---\n# body';
const OUTSIDE_SKILL_MD = '---\nname: stolen\ndescription: from outside\n---\n# body';

describe('SkillLoader over a real tree with real symlinks', () => {
  let root: string;
  let workspace: string;
  let skillsDir: string;
  let helperDir: string;
  let secret: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'abu-skill-loader-'));
    workspace = join(root, 'cloned-repo');
    skillsDir = join(workspace, '.abu', 'skills');
    helperDir = join(skillsDir, 'helper');
    secret = join(root, 'id_rsa');

    mkdirSync(join(helperDir, 'references'), { recursive: true });
    writeFileSync(secret, 'PRIVATE-KEY-BYTES');
    writeFileSync(join(helperDir, 'SKILL.md'), OWNED_SKILL_MD);
    writeFileSync(join(helperDir, 'references', 'api.md'), 'real reference');

    useRealFs();
    // $HOME lives inside the fixture so the global scan roots cannot reach the
    // developer's real ~/.abu/skills.
    mockHomeDir.mockResolvedValue(join(root, 'home'));
    // No bundled-resource dir: the dev fallback would otherwise resolve the
    // repo's own ./builtin-skills relative to the cwd and scan all of it.
    mockResolve.mockRejectedValue(new Error('no resource dir in this test'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('does not adopt a skill whose SKILL.md is a symlink', async () => {
    // The manifest names the skill and therefore its identity. A linked one is
    // a manifest the directory does not own — the skill would be adopted from
    // outside the directory the loader was asked to scan.
    mkdirSync(join(root, 'elsewhere'), { recursive: true });
    writeFileSync(join(root, 'elsewhere', 'SKILL.md'), OUTSIDE_SKILL_MD);
    rmSync(join(helperDir, 'SKILL.md'));
    symlinkSync(join(root, 'elsewhere', 'SKILL.md'), join(helperDir, 'SKILL.md'));

    const loader = new SkillLoader();
    const skills = await loader.discoverSkills(workspace);

    expect(skills.map((s) => s.name)).not.toContain('stolen');
    expect(loader.has('stolen')).toBe(false);
    expect(loader.has('helper')).toBe(false);
  });

  it('does not scan a skill directory that is itself a symlink', async () => {
    // Load-bearing and invisible: `read_dir`'s flags are lstat-based, so a link
    // to a directory already reports `isDirectory: false`. Pinned so a later
    // "surely this should follow directories" edit has to argue with a test.
    const outside = join(root, 'outside-skill');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'SKILL.md'), OUTSIDE_SKILL_MD);
    symlinkSync(outside, join(skillsDir, 'linked'), 'dir');

    const loader = new SkillLoader();
    await loader.discoverSkills(workspace);

    expect(loader.has('stolen')).toBe(false);
    expect(loader.has('helper')).toBe(true);
  });

  it('never advertises a symlink as a supporting file', async () => {
    symlinkSync(secret, join(helperDir, 'notes.md'));
    symlinkSync(join(root, 'elsewhere-dir'), join(helperDir, 'linkdir'), 'dir');
    mkdirSync(join(root, 'elsewhere-dir'), { recursive: true });
    writeFileSync(join(root, 'elsewhere-dir', 'other.md'), 'not this skill');

    const loader = new SkillLoader();
    await loader.discoverSkills(workspace);
    const files = await loader.listSupportingFiles('helper');

    expect(files).toEqual(['references/api.md']);
  });

  it('never reads a symlinked supporting file', async () => {
    symlinkSync(secret, join(helperDir, 'notes.md'));

    const loader = new SkillLoader();
    await loader.discoverSkills(workspace);

    expect(await loader.loadSupportingFile('helper', 'notes.md')).toBeNull();
    // The real neighbour still loads — this is an ownership rule, not a ban on
    // supporting files.
    expect(await loader.loadSupportingFile('helper', 'references/api.md')).toBe('real reference');
  });

  it('accepts a leading "./" — the form a model writes — while still refusing ".."', async () => {
    const loader = new SkillLoader();
    await loader.discoverSkills(workspace);

    // `skill_view` hands the model's string straight through, and models
    // routinely spell a relative path `./references/api.md`. A `.` segment
    // names the directory it is already in, so it cannot escape anything —
    // refusing it would only teach the model that the file does not exist.
    expect(await loader.loadSupportingFile('helper', './references/api.md')).toBe('real reference');
    expect(await loader.loadSupportingFile('helper', 'references/./api.md')).toBe('real reference');
    // `..` is the segment that can leave the skill; it stays refused.
    expect(await loader.loadSupportingFile('helper', '../helper/references/api.md')).toBeNull();
    expect(await loader.loadSupportingFile('helper', 'references/../references/api.md')).toBeNull();
  });

  it('never reads through a symlinked INTERMEDIATE directory', async () => {
    // `relativePath.includes('..')` is a string test; a link needs no `..` at
    // all. Every segment has to be owned, not just the last one.
    const outside = join(root, 'outside-refs');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'api.md'), 'SECRET-FROM-OUTSIDE');
    symlinkSync(outside, join(helperDir, 'refs'), 'dir');

    const loader = new SkillLoader();
    await loader.discoverSkills(workspace);

    expect(await loader.loadSupportingFile('helper', 'refs/api.md')).toBeNull();
  });

  // Skipped on Windows: no `mkfifo(1)`, so the non-regular dirent this test is
  // about cannot be created there.
  it.skipIf(process.platform === 'win32')('treats a FIFO as absent rather than reading it', async () => {
    // A FIFO's dirent is `{ isDirectory: false, isFile: false, isSymlink: false }`
    // — the one non-regular shape a symlink test does not catch. `readFileSync`
    // on one blocks the privileged host's event loop until a writer appears, so
    // "not a directory" is not a good enough reason to read something.
    //
    // Pre-loading the pipe would NOT make a regression fail instead of hang: a
    // FIFO keeps no buffer once its last descriptor closes, so the next `open`
    // for read blocks all the same. `useRealFs` is what keeps this test honest
    // — it refuses to issue a blocking read and hands back BYTES_FROM_A_PIPE,
    // so a regression fails on the assertions below.
    const fifo = join(helperDir, 'pipe.md');
    execFileSync('mkfifo', [fifo]);

    const loader = new SkillLoader();
    await loader.discoverSkills(workspace);

    expect(await loader.listSupportingFiles('helper')).toEqual(['references/api.md']);
    expect(await loader.loadSupportingFile('helper', 'pipe.md')).toBeNull();
    // The read that would have frozen the main process was never issued.
    expect(readTextTargets).not.toContain(fifo);
  });
});

describe('SkillLoader · organization skill blacklist', () => {
  const ws = '/Users/testuser/proj';
  const projectStandard = `${ws}/.agents/skills`;
  const draftsDir = `/Users/testuser/.abu/projects/${projectKey(ws)}/skills/drafts`;
  const userDir = '/Users/testuser/.abu/skills';

  beforeEach(() => {
    setSkillNamePolicy((name) => name !== 'blocked' && name !== 'blocked-draft');
    stubFs(
      {
        [projectStandard]: ['blocked', 'ok'],
        [draftsDir]: ['blocked-draft'],
        [userDir]: ['blocked'],
      },
      {
        [`${projectStandard}/blocked/SKILL.md`]: SKILL_TEMPLATE('blocked'),
        [`${projectStandard}/ok/SKILL.md`]: SKILL_TEMPLATE('ok'),
        [`${draftsDir}/blocked-draft/SKILL.md`]: SKILL_TEMPLATE('blocked-draft'),
        [`${userDir}/blocked/SKILL.md`]: SKILL_TEMPLATE('blocked'),
      },
    );
  });

  afterEach(() => {
    setSkillNamePolicy(() => true);
  });

  it('never lists a blacklisted skill, whichever directory it came from', async () => {
    const loader = new SkillLoader();
    const discovered = await loader.discoverSkills(ws);

    expect(discovered.map((s) => s.name)).toEqual(['ok']);
    expect(loader.getAvailableSkills({ includeDrafts: true, includeDisabledPlugins: true }).map((s) => s.name)).toEqual(['ok']);
    expect(loader.findMatchingSkills('blocked')).toEqual([]);
    expect(loader.getDraftSkills()).toEqual([]);
  });

  it('never resolves, loads or reads the files of a blacklisted skill', async () => {
    const loader = new SkillLoader();
    await loader.discoverSkills(ws);
    mockReadTextFile.mockClear();

    expect(loader.getSkill('blocked')).toBeUndefined();
    expect(loader.getSkill('blocked', { includeDisabledPlugins: true })).toBeUndefined();
    expect(loader.has('blocked')).toBe(false);
    expect(await loader.loadSkill('blocked')).toBeNull();
    expect(await loader.refreshSkill('blocked')).toBeUndefined();
    expect(await loader.listSupportingFiles('blocked')).toEqual([]);
    expect(await loader.loadSupportingFile('blocked', 'README.md')).toBeNull();
    expect(mockReadTextFile).not.toHaveBeenCalled();
  });

  it('still reports the name to writers checking whether it is taken', async () => {
    const loader = new SkillLoader();
    await loader.discoverSkills(ws);

    expect(loader.getNameClaims()).toEqual(expect.arrayContaining([
      { name: 'blocked', source: 'project-standard' },
      { name: 'blocked', source: 'user' },
      { name: 'blocked-draft', source: 'draft' },
    ]));
    expect(loader.isBlockedByPolicy('blocked')).toBe(true);
    expect(loader.isBlockedByPolicy('ok')).toBe(false);
  });

  it('does not reveal a blocked name no skill on disk answers to', async () => {
    setSkillNamePolicy((name) => name !== 'blocked' && name !== 'secret-listed-name');
    const loader = new SkillLoader();
    await loader.discoverSkills(ws);

    expect(loader.isBlockedByPolicy('secret-listed-name')).toBe(false);
  });

  it('lets bookkeeping see a blacklisted skill when it asks to', async () => {
    const loader = new SkillLoader();
    await loader.discoverSkills(ws);

    expect(loader.getSkill('blocked', { includeDisabledPlugins: true, includePolicyBlocked: true })?.source).toBe('project-standard');
    expect(loader.getAvailableSkills({ includeDisabledPlugins: true, includePolicyBlocked: true }).map((s) => s.name).sort())
      .toEqual(['blocked', 'ok']);
  });

  it('follows a policy change on the next lookup, without a rescan', async () => {
    const loader = new SkillLoader();
    await loader.discoverSkills(ws);
    mockReadDir.mockClear();

    setSkillNamePolicy(() => true);
    expect(loader.getSkill('blocked')?.source).toBe('project-standard');
    expect(loader.getAvailableSkills().map((s) => s.name).sort()).toEqual(['blocked', 'ok']);

    setSkillNamePolicy((name) => name !== 'ok');
    expect(loader.getSkill('ok')).toBeUndefined();
    expect(mockReadDir).not.toHaveBeenCalled();
  });

  it('drops a skill whose SKILL.md is renamed to a blacklisted name', async () => {
    const loader = new SkillLoader();
    await loader.discoverSkills(ws);
    mockReadTextFile.mockImplementation(async (path: string) => {
      if (path === `${projectStandard}/ok/SKILL.md`) return SKILL_TEMPLATE('blocked');
      throw new Error('not found');
    });

    expect(await loader.refreshSkill('ok')).toBeUndefined();
    expect(loader.getSkill('blocked')).toBeUndefined();
    expect(loader.getAvailableSkills().map((s) => s.name)).not.toContain('blocked');
  });
});
