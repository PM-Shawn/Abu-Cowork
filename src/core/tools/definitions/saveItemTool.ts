import { exists, readDir, readTextFile, writeTextFile } from '@tauri-apps/plugin-fs';
import { isPlainPathSegment } from '@abu/protocol/library-files';
import { readAgentIdentity, wantedAgentIdentity, withAgentIdentity } from '@/core/agent/agentIdentityCarry';
import { parseAvatarValue } from '@/core/team/avatarValue';
import type { ToolDefinition, SubagentDefinition, SkillSource } from '../../../types';
import { skillLoader, parseSkillFile } from '../../skill/loader';
import { agentRegistry, parseAgentFile, getBuiltinAgentNames } from '../../agent/registry';
import { resolveSubagentToolNames } from '../../agent/subagentToolRoster';
import { matchesToolName, toolPatternName } from '../../skill/toolFilter';
import { joinPath, ensureParentDir } from '../../../utils/pathUtils';
import { ITEM_NAME_RE, AGENT_NAME_RE, isItemNameTaken } from '../../../utils/validation';
import { isPluginOwnedAgent } from '../../../utils/agentSource';
import { abuItemPaths } from '../helpers/abuItemPaths';
import { refreshLibrary } from '../helpers/libraryHost';
import { TOOL_NAMES } from '../toolNames';
import { getI18n, format } from '../../../i18n';

// --- save_skill / save_agent: bypass pathSafety for ~/.abu/ writes ---

/**
 * The AGENT.md to write for the model's `content`, or null when nothing may be
 * written.
 *
 * The model writes the whole file, but the agent's identity is not its to
 * change: overwriting an existing agent keeps that file's role-id / created
 * stamp, a new agent is stamped now and never gets an invented role-id.
 *
 * Fail closed with the registry's own reader: the result must load through
 * `parseAgentFile` with exactly that identity. `withAgentIdentity` edits the
 * YAML syntax tree, while the registry reads the resolved JS object — alias
 * or merge keys, directives, or content the registry cannot load at all make
 * the two disagree, and such a file is refused rather than written.
 */
function agentMdWithIdentity(
  filePath: string,
  existingRaw: string | null,
  content: string,
): { md: string; name: string; avatar: string | undefined } | null {
  const existing = existingRaw === null ? null : readAgentIdentity(existingRaw);
  const now = Date.now();
  const md = withAgentIdentity(content, existing, now);
  const wanted = wantedAgentIdentity(existing, now);
  const readBack = parseAgentFile(md, filePath);
  if (!readBack || readBack.roleId !== wanted.roleId || readBack.createdAt !== wanted.createdAt) return null;
  return { md, name: readBack.name, avatar: readBack.avatar };
}

/**
 * Entries of a role card's `tools:` / `disallowed-tools:` that name a tool
 * nothing answers to — a typo like `web_serach` used to be saved as written
 * and then silently narrowed the expert to nothing at dispatch time.
 *
 * Only plain built-in names are checked. A `*` pattern covers names that
 * cannot be enumerated up front, and an MCP `server__tool` name belongs to a
 * connector that may simply be disconnected while the expert is saved —
 * refusing either would make saving depend on what happens to be running.
 *
 * Both exemptions read the tool-NAME half only (`toolPatternName`): an entry
 * such as `writ_file(/src/**)` or `run_command(a__b)` carries the `*` / `__`
 * in its input constraint, which says nothing about whether the tool exists.
 */
function unknownAgentToolNames(agent: SubagentDefinition): string[] {
  const builtinNames: string[] = Object.values(TOOL_NAMES);
  const declared = [...(agent.tools ?? []), ...(agent.disallowedTools ?? [])];
  return [...new Set(declared.filter((entry) => {
    const declaredName = toolPatternName(entry);
    return !declaredName.includes('*')
      && !declaredName.includes('__')
      && !builtinNames.some((name) => matchesToolName(name, entry));
  }))];
}

/**
 * Skill sources a user skill must never take the name of: the loader scans
 * `~/.abu/skills` before them, so a user SKILL.md under that name would hide
 * the builtin / plugin / enterprise skill everywhere it is referenced.
 */
const RESERVED_SKILL_SOURCES: ReadonlySet<SkillSource | undefined> = new Set<SkillSource>(['builtin', 'plugin', 'enterprise']);

/**
 * Names the registry already resolves, split into `reserved` (never the user's
 * to write: built-in, plugin-provided including disabled plugins, managed) and
 * `listed` (every name it resolves, the user's own included).
 */
function registeredItemNames(isSkill: boolean): { reserved: string[]; listed: string[] } {
  if (isSkill) {
    const skills = skillLoader.getAvailableSkills({ includeDrafts: true, includeDisabledPlugins: true });
    return {
      reserved: skills.filter((s) => RESERVED_SKILL_SOURCES.has(s.source)).map((s) => s.name),
      listed: skills.map((s) => s.name),
    };
  }
  // Builtins come from the static list, not the registry: they must be refused
  // even before discovery ran. The registry prefers a local file over a
  // builtin (`registerBuiltins` then `scanDirectory`, same map key), so a user
  // `abu/AGENT.md` would replace the default assistant.
  const agents = agentRegistry.getAvailableAgents({ includeDisabledPlugins: true });
  return {
    reserved: [
      ...getBuiltinAgentNames(),
      ...agents.filter((a) => isPluginOwnedAgent(a) || a.managed !== undefined).map((a) => a.name),
    ],
    listed: agents.map((a) => a.name),
  };
}

async function folderNames(dir: string): Promise<string[]> {
  try {
    return (await readDir(dir)).filter((entry) => entry.isDirectory).map((entry) => entry.name);
  } catch {
    return [];
  }
}

/**
 * May `name` be written to `filePath` (`<itemsDir>/<name>/<manifest>`)?
 *
 * - `in-use`: a built-in / plugin item owns the name, another item's name
 *   differs from it only in letter case (the same folder on macOS / Windows),
 *   the registry resolves it to an item that does not live at `filePath`
 *   (project-level, …), or the manifest at `filePath` is filed under another
 *   name — writing would replace or hide that item. Refused whatever
 *   `overwrite` says.
 * - `exists`: the manifest is already there and the caller did not say
 *   `overwrite` — creating must never silently replace an existing item.
 *
 * On success, `existingRaw` is the manifest being replaced (null for a new
 * item), read once here so the identity carry needs no second read.
 */
async function checkSaveTarget(
  isSkill: boolean,
  name: string,
  itemsDir: string,
  filePath: string,
  overwrite: boolean,
): Promise<{ refused: 'in-use' | 'exists' } | { refused: null; existingRaw: string | null }> {
  const { reserved, listed } = registeredItemNames(isSkill);
  if (isItemNameTaken(name, null, reserved)) return { refused: 'in-use' };
  if (isItemNameTaken(name, name, [...listed, ...(await folderNames(itemsDir))])) return { refused: 'in-use' };

  if (!(await exists(filePath))) {
    return listed.includes(name) ? { refused: 'in-use' } : { refused: null, existingRaw: null };
  }
  const existingRaw = await readTextFile(filePath);
  // A plugin's AGENT.md the registry has not listed (yet): still the plugin's.
  const existingAgent = isSkill ? null : parseAgentFile(existingRaw, filePath);
  if (existingAgent && isPluginOwnedAgent(existingAgent)) return { refused: 'in-use' };
  // The manifest in that folder is filed under another name (hand-made
  // `foo/AGENT.md` with `name: bar`): replacing it would make `bar` vanish,
  // though nothing in this call named `bar`. A manifest that no longer parses
  // is filed under no name, so it stays replaceable (and its identity carried).
  const existingName = isSkill ? parseSkillFile(existingRaw, filePath)?.name : existingAgent?.name;
  if (existingName !== undefined && existingName !== name) return { refused: 'in-use' };
  return overwrite ? { refused: null, existingRaw } : { refused: 'exists' };
}

type SupportingFile = { path: string; content: string };

/**
 * New writes only: a preset icon reference, or exactly one visible emoji.
 * Avatars already stored (an emoji a user typed by hand years ago, say) are
 * never rewritten here — this only refuses what a model asks to write now,
 * because anything else renders as raw text wherever the avatar is shown.
 */
export function isValidNewAvatar(value: string): boolean {
  if (!value) return true;
  const parsed = parseAvatarValue(value);
  if (parsed.kind === 'icon') return true;
  if (parsed.kind !== 'emoji' || value.length > 64) return false;
  return [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(value)].length === 1
    && /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|[#*0-9]️?⃣)/u.test(value);
}

/**
 * The `files` to write, or why the whole call must be refused.
 *
 * Every entry is checked before anything touches disk: a refusal found
 * halfway through the list used to leave the manifest (and the entries before
 * it) written under a call that reported failure. Every segment of every
 * path must be plain ({@link isPlainPathSegment}) — which also refuses a
 * leading separator (root, UNC) as an empty segment. An entry whose first
 * segment is the manifest is refused too: it would replace the manifest just
 * checked (name, identity) with unchecked text, or write beneath that file.
 * Compared ignoring letter case, because `agent.md` is `AGENT.md` on macOS /
 * Windows.
 */
function checkSupportingFiles(
  raw: unknown,
  fileName: string,
  t: ReturnType<typeof getI18n>['toolResult']['agent'],
): { refusal: string } | { files: SupportingFile[] } {
  if (raw === undefined || raw === null) return { files: [] };
  if (!Array.isArray(raw)) return { refusal: format(t.errInvalidFileEntry, { index: '0' }) };
  const files: SupportingFile[] = [];
  for (const [index, entry] of raw.entries()) {
    const { path, content } = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<string, unknown>;
    if (typeof path !== 'string' || typeof content !== 'string') {
      return { refusal: format(t.errInvalidFileEntry, { index: String(index) }) };
    }
    if (path === '') return { refusal: format(t.errInvalidFileEntry, { index: String(index) }) };
    const segments = path.split(/[\\/]/);
    if (!segments.every(isPlainPathSegment)) return { refusal: format(t.errUnsafeFilePath, { p: path }) };
    if (segments[0].toLowerCase() === fileName.toLowerCase()) {
      return { refusal: format(t.errFileIsManifest, { p: path, fileName }) };
    }
    files.push({ path, content });
  }
  return { files };
}

/**
 * Exported for tests. Only the agent variant is registered (`saveAgentTool`
 * below); `save_skill` was replaced by `skill_manage`.
 */
export function createSaveItemTool(kind: 'skill' | 'agent'): ToolDefinition {
  const isSkill = kind === 'skill';
  const folder = isSkill ? 'skills' : 'agents';
  const fileName = isSkill ? 'SKILL.md' : 'AGENT.md';

  return {
    name: isSkill ? TOOL_NAMES.SAVE_SKILL : TOOL_NAMES.SAVE_AGENT,
    description: `Save a custom ${kind} file to ~/.abu/${folder}/{name}/${fileName}. Use when the user asks to create or modify a ${kind}. Only provide the name and content — the path is computed automatically; the name in the content's frontmatter must equal name. A name used by a built-in or plugin ${kind}, or by another ${kind} whose name differs only in letter case, is refused. If a ${kind} with this name already exists, nothing is written unless overwrite is true: pass overwrite: true only when the user asked to change that existing ${kind}; when creating a new one, choose another name instead. Optionally pass a files array to also save supporting files such as scripts and reference documents.`,
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: `${kind} name (lowercase, hyphens allowed, e.g. "${isSkill ? 'git-commit' : 'doc-writer'}")` },
        content: { type: 'string', description: `Full ${fileName} content including YAML frontmatter` },
        overwrite: {
          type: 'boolean',
          description: `Replace the existing ${kind} with this name. Only when the user asked to modify that ${kind}; omit when creating a new one.`,
        },
        files: {
          type: 'array',
          description: 'Optional supporting files (scripts, references, assets) to save alongside the main file.',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Relative path within the skill/agent dir, e.g. "scripts/render.mjs" or "references/api-docs.md"' },
              content: { type: 'string', description: 'File text content' },
            },
            required: ['path', 'content'],
          },
        },
      },
      required: ['name', 'content'],
    },
    execute: async (input) => {
      const name = (input.name as string).trim();
      const content = input.content as string;
      const t = getI18n().toolResult.agent;
      const label = isSkill ? t.labelSkill : t.labelAgent;

      // Agents allow unicode names (数据分析师); skills keep the strict slug.
      const nameRe = isSkill ? ITEM_NAME_RE : AGENT_NAME_RE;
      // A Windows device name (`nul`, `con`, …) is not a folder that can be created.
      if (!nameRe.test(name) || !isPlainPathSegment(name)) {
        return format(t.errInvalidName, { label, name });
      }

      // Content-only refusal, before any path is resolved or any file touched:
      // a `tools:` / `disallowed-tools:` the roster resolver cannot parse would
      // otherwise be written and then silently ignored at dispatch time, so the
      // agent would run with no tool boundary at all. Content the registry
      // cannot read is left to `agentMdWithIdentity` below, which refuses it
      // with the detailed frontmatter message.
      const declaredAgent = isSkill ? null : parseAgentFile(content, '');
      if (declaredAgent) {
        const { invalidField } = resolveSubagentToolNames([], declaredAgent);
        if (invalidField) {
          return format(t.errInvalidAgentTools, { field: invalidField === 'tools' ? 'tools' : 'disallowed-tools' });
        }
        const unknownTools = unknownAgentToolNames(declaredAgent);
        if (unknownTools.length > 0) {
          return format(t.errUnknownAgentTool, { names: unknownTools.join(', ') });
        }
      }

      const supporting = checkSupportingFiles(input.files, fileName, t);
      if ('refusal' in supporting) return supporting.refusal;

      const { itemsDir, itemDir, filePath } = await abuItemPaths(folder, name, fileName);

      const target = await checkSaveTarget(isSkill, name, itemsDir, filePath, input.overwrite === true);
      if (target.refused !== null) {
        return format(target.refused === 'in-use' ? t.errNameInUse : t.errItemExists, { label, name });
      }

      let mainContent = content;
      let manifestName: string | undefined;
      let manifestAvatar: string | undefined;
      if (isSkill) {
        manifestName = parseSkillFile(content, filePath)?.name;
      } else {
        const agent = agentMdWithIdentity(filePath, target.existingRaw, content);
        if (agent === null) return format(t.errAgentFrontmatterInvalid, { name });
        mainContent = agent.md;
        manifestName = agent.name;
        manifestAvatar = agent.avatar;
      }
      // The registry keys an item by its frontmatter name, not its folder: a
      // mismatch would file it under a name this call never checked.
      if (manifestName !== name) {
        return format(t.errManifestNameMismatch, { label, name, found: manifestName ?? '', fileName });
      }
      // Still nothing written: a refusal here leaves no half-saved agent.
      // String(): YAML types `avatar: 123` as a number, which would reach the
      // renderer as raw text just like any other unsupported value.
      if (!isSkill && manifestAvatar !== undefined && !isValidNewAvatar(String(manifestAvatar).trim())) {
        return t.errInvalidAvatar;
      }

      await ensureParentDir(filePath);
      if (target.existingRaw === null) {
        // Creating: the host writes only if the manifest is still absent, so
        // another loop creating the same name since the check above cannot be
        // overwritten. A manifest now there is that loop's — report it as
        // existing; any other failure is a real one.
        try {
          await writeTextFile(filePath, mainContent, { createNew: true });
        } catch (err) {
          if (await exists(filePath)) return format(t.errItemExists, { label, name });
          throw err;
        }
      } else {
        await writeTextFile(filePath, mainContent);
      }

      // Supporting files, all checked above before the manifest was written.
      const writtenFiles: string[] = [];
      for (const file of supporting.files) {
        const targetPath = joinPath(itemDir, file.path);
        await ensureParentDir(targetPath);
        await writeTextFile(targetPath, file.content);
        writtenFiles.push(file.path);
      }

      // Refresh discovery so the new item appears in UI immediately
      await refreshLibrary();

      const fileList = writtenFiles.length
        ? format(t.savedFileList, { list: writtenFiles.map(f => `  - ${f}`).join('\n') })
        : '';

      if (isSkill) {
        return format(t.skillSaved, { label, name, filePath, fileList });
      }
      return format(t.agentSaved, { label, name, filePath, fileList });
    },
    isConcurrencySafe: false,
  };
}

// save_skill was removed in favor of skill_manage (Module E self-evolution).
// The factory above is retained because save_agent still uses it; once agent
// authoring gets its own workflow, both can be deleted.
export const saveAgentTool = createSaveItemTool('agent');
