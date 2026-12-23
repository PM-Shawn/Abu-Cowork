import type { ToolDefinition } from '@/types';
import { executeImageEdit } from '@/core/media/mediaJobs';
import { editImageSpec } from './editImageSpec';

export const editImageTool: ToolDefinition = {
  ...editImageSpec,
  execute: async (input, context) => {
    if (!context?.conversationId || typeof input.request_id !== 'string') throw new Error('Image edit requires an originating conversation and request');
    const record = await executeImageEdit(context.conversationId, input.request_id);
    if (record.job.generationState !== 'completed') {
      const reason = record.job.error ? ` Reason: ${record.job.error}. Explain this cause to the user.` : '';
      return `Image edit status: ${record.job.generationState}.${reason} This request has already been submitted; do not submit it again.`;
    }
    return `Image edit completed. The application has displayed ${record.artifacts.length} image result(s) in this conversation. Do not duplicate the files in the reply.`;
  },
};
