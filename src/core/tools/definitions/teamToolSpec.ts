import type { ToolDefinition } from '@/types';
import { TOOL_NAMES } from '@/core/tools/toolNames';

/** What the model sees of `save_team`, on this computer and in a cloud task that calls it here. */
export const teamToolSpec: Pick<ToolDefinition, 'name' | 'description' | 'inputSchema'> = {
  name: TOOL_NAMES.SAVE_TEAM,
  description: 'Create or modify a persistent team when the user asks. An existing team with the same name has its roster replaced. Pass exact available agent names for leader and members; unknown or unavailable names fail without saving the team. Omitted optional fields are preserved on updates; pass an empty string or array to clear a field, or false to disable plan approval. This tool never deletes teams.',
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Team name; an existing name replaces that team.' },
      leader: { type: 'string', description: 'Exact agent name of the team leader.' },
      members: { type: 'array', items: { type: 'string' }, description: 'Exact agent names; the leader is included automatically.' },
      description: { type: 'string', description: 'One sentence describing the team.' },
      intro: { type: 'string', description: 'Brief first-contact greeting that invites the user to describe their goal. Not a description or a task prompt.' },
      expertise: { type: 'array', items: { type: 'string' }, description: 'Display-only areas of expertise, usually three.' },
      samplePrompts: { type: 'array', items: { type: 'string' }, description: 'Suggested questions, usually three; clicking only prefills a new chat.' },
      avatar: { type: 'string', description: 'Optional valid built-in icon reference, e.g. icon:chart-bar/blue, or one emoji. Empty clears the avatar.' },
      requirePlanApproval: { type: 'boolean', description: 'Whether the leader waits for user approval before executing its plan. Defaults to false on creation; omitted preserves the setting on updates.' },
      leaderNote: { type: 'string', description: 'Extra instructions for the leader when working with this team.' },
    },
    required: ['name', 'leader', 'members'],
  },
};
