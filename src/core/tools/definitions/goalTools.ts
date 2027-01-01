import type { ToolDefinition } from '../../../types';
import { executeManageGoal } from '../../goal/manageGoal';
import { manageGoalSpec } from '../../goal/manageGoalSpec';

export const manageGoalTool: ToolDefinition = {
  ...manageGoalSpec,
  execute: (input, context) => executeManageGoal(input, context),
};
