import type { ToolDefinition } from '../../../types';
import { getAllTools } from '../registry';
import { createToolSearchTool } from './runtimeInfoSpecs';

export const toolSearchTool: ToolDefinition = createToolSearchTool(() => getAllTools());
