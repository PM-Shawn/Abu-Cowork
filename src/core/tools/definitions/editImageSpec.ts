import type { ToolDefinition } from '@/types';
import { TOOL_NAMES } from '../toolNames';

/** `edit_image` as the model sees it, on this computer and in a cloud task. */
export const editImageSpec: Omit<ToolDefinition, 'execute'> = {
  name: TOOL_NAMES.EDIT_IMAGE,
  description: 'Execute a user-submitted image edit by its request ID. The application holds the original image, comments, drawing and selection. Use the exact request ID supplied with the user message. The same ID returns the existing job and never starts another paid generation.',
  inputSchema: { type: 'object', properties: { request_id: { type: 'string', description: 'The request ID attached to the user message.' } }, required: ['request_id'] },
  isConcurrencySafe: true,
};
