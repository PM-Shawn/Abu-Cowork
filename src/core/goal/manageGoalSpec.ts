import type { ToolDefinition } from '@/types';
import { TOOL_NAMES } from '@/core/tools/toolNames';
import type { GoalToolAction } from './goalAuthority';
import { GOAL_BLOCK_AFTER_ROUNDS } from './goalTypes';

export const MANAGE_GOAL_ACTIONS: readonly GoalToolAction[] = ['get', 'create', 'edit', 'pause', 'resume', 'complete', 'block'];

/**
 * `manage_goal` as the model sees it: name, description and input schema. A host offers it
 * with its own execution: the desktop runs `executeManageGoal` (manageGoal.ts) in the shell,
 * a server worker hands each call to its daemon, which runs the same function.
 */
export const manageGoalSpec: Pick<ToolDefinition, 'name' | 'description' | 'inputSchema'> = {
  name: TOOL_NAMES.MANAGE_GOAL,
  description: [
    "Manage this conversation's goal (goal mode). While a goal is active, the app automatically starts new rounds in this same conversation after each run ends, until the goal is completed, blocked, paused by the user, or out of rounds.",
    'Actions:',
    '- get: read the current goal.',
    '- create: set a goal. Use it when the user\'s own message asks for work to keep going until it is done (in any language, e.g. "finish all of them", "keep going until it passes"). Never create a goal on your own initiative. Only one unfinished goal per conversation.',
    '- edit: replace the objective when the user changes what they want.',
    '- pause: pause automatic rounds when the user asks.',
    '- resume: restart automatic rounds for a paused, blocked or stopped goal when the user\'s own message asks to continue it (in any language, e.g. "keep going", "continue"). Harmless when the goal is already running.',
    '- complete: mark the goal achieved. Only when the WHOLE objective is done and verified against the workspace and tool results; give a summary and concrete evidence (files produced, checks run, counts). Partial progress is not complete.',
    `- block: mark the goal blocked when no meaningful progress is possible without the user or an external change, after at least ${GOAL_BLOCK_AFTER_ROUNDS} rounds. Difficulty, uncertainty or remaining work is not blocked. State exactly what is needed from the user.`,
  ].join('\n'),
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: [...MANAGE_GOAL_ACTIONS], description: 'What to do with the goal.' },
      objective: { type: 'string', description: 'create / edit: the goal, stated as a checkable end state in the user\'s words.' },
      max_rounds: { type: 'number', description: 'create: optional round budget. Only set it when the user asks for a limit.' },
      summary: { type: 'string', description: 'complete: what was achieved.' },
      evidence: {
        type: 'array',
        items: { type: 'string' },
        description: 'complete: concrete evidence that the whole objective is met (file paths, checks run and their results, counts).',
      },
      reason: { type: 'string', description: 'block: the blocking condition and what is needed from the user.' },
    },
    required: ['action'],
  },
};
