import { describe, expect, it } from 'vitest';
import { classifySelfExtension, skillWriteAffectsAllTasks } from './selfExtensionPolicy';
import { getI18n } from '@/i18n';

describe('classifySelfExtension', () => {
  it.each([
    ['manage_trigger', 'create'],
    ['manage_trigger', 'update'],
    ['manage_trigger', 'delete'],
    ['manage_trigger', 'pause'],
    ['manage_trigger', 'resume'],
    ['manage_scheduled_task', 'create'],
    ['manage_scheduled_task', 'update'],
    ['manage_scheduled_task', 'delete'],
    ['manage_scheduled_task', 'pause'],
    ['manage_scheduled_task', 'resume'],
    ['manage_file_watch', 'add'],
    ['manage_file_watch', 'remove'],
    ['manage_file_watch', 'toggle'],
  ])('classifies %s(%s) as a durable self-extension', (name, action) => {
    expect(classifySelfExtension(name, { action })).toEqual({ summary: `${name} (${action})` });
  });

  it.each(['manage_trigger', 'manage_scheduled_task', 'manage_file_watch'])(
    'leaves the read-only %s(list) action outside the self-extension gate',
    (name) => {
      expect(classifySelfExtension(name, { action: 'list' })).toBeNull();
    },
  );

  it.each(['manage_trigger', 'manage_scheduled_task', 'manage_file_watch'])(
    'fails closed for an unknown %s action',
    (name) => {
      expect(classifySelfExtension(name, { action: 'future_mutation' })).toEqual({
        summary: `${name} (future_mutation)`,
      });
    },
  );

  it.each(['manage_trigger', 'manage_scheduled_task', 'manage_file_watch'])(
    'fails closed when %s omits its action',
    (name) => {
      expect(classifySelfExtension(name, {})).toEqual({ summary: name });
    },
  );

  // The approval is the one check on "the user asked to change that expert":
  // it must say whether this save creates an expert or replaces one, decided
  // from disk by the caller — never from the model's own `overwrite` flag.
  describe('save_agent says whether it creates or replaces', () => {
    const t = () => getI18n().commandConfirm;

    it('says "new" when no AGENT.md is there, whatever the model claims', () => {
      expect(classifySelfExtension('save_agent', { name: 'reviewer', overwrite: true }, { saveAgentReplaces: false }))
        .toEqual({ summary: `save_agent (${t().selfExtensionSaveAgentNew}): reviewer` });
    });

    it('says "replaces" when an AGENT.md is there, even without overwrite', () => {
      expect(classifySelfExtension('save_agent', { name: 'reviewer' }, { saveAgentReplaces: true }))
        .toEqual({ summary: `save_agent (${t().selfExtensionSaveAgentReplace}): reviewer` });
    });

    it('says "replaces" when the caller could not tell', () => {
      expect(classifySelfExtension('save_agent', { name: 'reviewer' }))
        .toEqual({ summary: `save_agent (${t().selfExtensionSaveAgentReplace}): reviewer` });
    });

    it('keeps the two labels distinct', () => {
      expect(t().selfExtensionSaveAgentNew).not.toBe(t().selfExtensionSaveAgentReplace);
    });
  });

  // `save_team` overwrites by name and writes `leaderNote` — free text that is
  // injected into this team's instructions on every later run. Same durable
  // foothold as a subagent, so the same gate and the same create/replace split.
  describe('save_team says whether it creates or replaces', () => {
    const t = () => getI18n().commandConfirm;

    it('says "new" when no team carries that name', () => {
      expect(classifySelfExtension('save_team', { name: '数据小队', leader: 'a', members: [] }, { saveTeamReplaces: false }))
        .toEqual({ summary: `save_team (${t().selfExtensionSaveTeamNew}): 数据小队` });
    });

    it('says "replaces" when a team of that name already exists', () => {
      expect(classifySelfExtension('save_team', { name: '数据小队', leader: 'a', members: [] }, { saveTeamReplaces: true }))
        .toEqual({ summary: `save_team (${t().selfExtensionSaveTeamReplace}): 数据小队` });
    });

    it('says "replaces" when the caller could not tell', () => {
      expect(classifySelfExtension('save_team', { name: '数据小队' }))
        .toEqual({ summary: `save_team (${t().selfExtensionSaveTeamReplace}): 数据小队` });
    });

    it('still classifies a call with no usable name, so it cannot slip the gate', () => {
      expect(classifySelfExtension('save_team', {}, { saveTeamReplaces: false }))
        .toEqual({ summary: `save_team (${t().selfExtensionSaveTeamNew})` });
    });

    it('keeps the two labels distinct, and apart from the expert ones', () => {
      expect(t().selfExtensionSaveTeamNew).not.toBe(t().selfExtensionSaveTeamReplace);
      expect(t().selfExtensionSaveTeamNew).not.toBe(t().selfExtensionSaveAgentNew);
    });
  });
});

describe('skillWriteAffectsAllTasks', () => {
  it('names every write to the skills all tasks use', () => {
    for (const action of ['create', 'patch', 'write_file', 'edit', 'delete', 'remove_file']) {
      expect(skillWriteAffectsAllTasks({ action, name: 'notes' }, false)).toEqual({ summary: `skill_manage (${action}): notes` });
      expect(skillWriteAffectsAllTasks({ action, name: 'notes' }, true)).toBeNull();
    }
  });

  it('names an install with its source, in a project as well', () => {
    const input = { action: 'install', source: 'https://skills.example/notes.zip', name: 'notes' };
    for (const hasProject of [true, false]) {
      expect(skillWriteAffectsAllTasks(input, hasProject)).toEqual({ summary: 'skill_manage (install): https://skills.example/notes.zip' });
    }
  });

  it('still names a call that states no skill', () => {
    expect(skillWriteAffectsAllTasks({}, false)).toEqual({ summary: 'skill_manage ()' });
  });
});
