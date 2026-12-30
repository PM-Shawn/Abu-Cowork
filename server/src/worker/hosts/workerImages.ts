import path from 'node:path';
import { z } from 'zod';
import type { ToolDefinition } from '@/types';
import { getI18n } from '@/i18n';
import { describeImageFailure, describeSavedImage } from '@/core/llm/imageGen/outcomeText';
import { FileOperationDenied } from '@/core/tools/fileOperation';
import { editImageSpec } from '@/core/tools/definitions/editImageSpec';
import { createGenerateImageSpec } from '@/core/tools/definitions/generateImageSpec';
import { isRemoteReference, parseReferenceImages } from '@/core/tools/referenceImages';
import { daemonMethods } from '@abu/protocol/worker';
import type { DaemonChannel } from '../daemonChannel';
import { runExternalOperation } from '../externalOps';
import { ENV_WORKSPACE, toEnvPath, writablePath } from './envFiles';

const generateInput = z.object({
  prompt: z.string().refine(text => text.trim() !== '', 'prompt must not be empty'),
  size: z.string().optional(), style: z.string().optional(), save_path: z.string().optional(),
});

/** The files a `generate_image` call reads and the one it writes; a call that names no path writes into the task folder. */
export function generateImageTargets(input: Record<string, unknown>): Array<{ path: string; capability: 'read' | 'write' }> {
  const resolve = (target: string) => path.posix.resolve(ENV_WORKSPACE, target);
  return [
    ...parseReferenceImages(input.reference_images).filter(entry => !isRemoteReference(entry))
      .map(entry => ({ path: resolve(entry), capability: 'read' as const })),
    { path: resolve(typeof input.save_path === 'string' ? input.save_path : '.'), capability: 'write' },
  ];
}

/** Where a picture goes when the call names no place: a resumed call finds it under the name its first attempt chose. */
function defaultPicturePath(toolUseId: string): string {
  return path.posix.join(ENV_WORKSPACE, `abu-image-${toolUseId.replace(/[^A-Za-z0-9_-]/gu, '').slice(-12)}.png`);
}

/**
 * `edit_image` in a cloud task: sends the edit the person submitted with a message. The daemon
 * holds the edit and its pictures' digests, so the call carries nothing but its id.
 */
export function createWorkerEditImageTool(daemon: Pick<DaemonChannel, 'request'>): ToolDefinition {
  return {
    ...editImageSpec, externalEffect: 'always', location: 'server',
    async execute(input, context) {
      const toolUseId = context?.toolCallId;
      if (!toolUseId) throw new Error('edit_image requires its tool call identity');
      const target = defaultPicturePath(toolUseId);
      const request = daemonMethods['image.edit'].params.safeParse({
        toolUseId, requestId: input.request_id, output: { shown: target, path: writablePath(target) },
      });
      if (!request.success) return `Error: Invalid image edit: ${request.error.issues[0].message}`;
      return runExternalOperation(daemon, { toolUseId, toolName: editImageSpec.name, input, reportMetadata: context.reportMetadata }, async () => {
        const outcome = await daemon.request('image.edit', request.data);
        if ('failure' in outcome) return describeImageFailure(outcome.failure);
        if ('submitted' in outcome) return getI18n().toolResult.media.editSubmitted;
        return describeSavedImage({ path: outcome.saved, references: 0 });
      });
    },
  };
}

/**
 * `generate_image` in a cloud task. The daemon holds the key, sends the request and writes the
 * picture; the worker checks the arguments before the paid request is recorded, and words the
 * outcome in the language of the run.
 */
export function createWorkerGenerateImageTool(daemon: Pick<DaemonChannel, 'request'>): ToolDefinition {
  return {
    ...createGenerateImageSpec('the task folder'), externalEffect: 'always', location: 'server',
    async execute(input, context) {
      const toolUseId = context?.toolCallId;
      if (!toolUseId) throw new Error('generate_image requires its tool call identity');
      const parsed = generateInput.safeParse(input);
      if (!parsed.success) return `Error: Invalid image arguments: ${parsed.error.issues[0].message}`;
      const { prompt, size, style, save_path: savePath } = parsed.data;
      const target = savePath ? path.posix.resolve(ENV_WORKSPACE, savePath) : defaultPicturePath(toolUseId);
      let files;
      try {
        files = {
          output: writablePath(target),
          references: parseReferenceImages(input.reference_images).map(entry => isRemoteReference(entry)
            ? { url: entry } : { shown: entry, path: toEnvPath(path.posix.resolve(ENV_WORKSPACE, entry)) }),
        };
      } catch (error) {
        if (error instanceof FileOperationDenied) return error.message;
        throw error;
      }
      const request = daemonMethods['image.generate'].params.safeParse({
        toolUseId, prompt, ...(size && { size }), style: style || 'vivid', ...files,
      });
      if (!request.success) return `Error: Invalid image arguments: ${request.error.issues[0].message}`;
      return runExternalOperation(daemon, { toolUseId, toolName: 'generate_image', input, reportMetadata: context.reportMetadata }, async () => {
        const outcome = await daemon.request('image.generate', request.data);
        return 'failure' in outcome ? describeImageFailure(outcome.failure) : describeSavedImage({ path: target, ...outcome });
      });
    },
  };
}
