import { writeFile as writeBinFile } from '@tauri-apps/plugin-fs';
import { downloadDir } from '@tauri-apps/api/path';
import type { ToolDefinition } from '../../../types';
import { joinPath, ensureParentDir } from '../../../utils/pathUtils';
import { getTauriFetch } from '../../llm/tauriFetch';
import { generateImage } from '../../llm/imageGen/generate';
import { describeImageFailure, describeSavedImage } from '../../llm/imageGen/outcomeText';
import { getUsableImageBackend } from '../../../stores/settingsStore';
import { getSettingsReader } from '../../agent/ports/settingsReader';
import { useWorkspaceStore } from '../../../stores/workspaceStore';
import { runFileOperationStage } from '@/core/tools/fileOperation';
import { readFile as readBinFile } from '../fsBridge';
import { parseReferenceImages } from '../referenceImages';
import { createGenerateImageSpec } from './generateImageSpec';

// `process_image` lives in its own file (P1-3d-5 slice 1) so the sidecar can
// register it locally without dragging in generateImageTool's store imports
// (getUsableImageBackend/useWorkspaceStore, above) — import it from
// `./processImageTool` directly.

export const generateImageTool: ToolDefinition = {
  ...createGenerateImageSpec('Downloads folder'),
  execute: async (input, context) => {
    const files = context?.files;
    try {
      // Freeze the output before any generation request can start.
      let finalPath = input.save_path as string | undefined;
      if (!finalPath) {
        const workspacePath = context?.workspacePath ?? useWorkspaceStore.getState().currentPath;
        const baseDir = workspacePath || await downloadDir();
        finalPath = joinPath(baseDir, `abu-image-${Date.now()}.png`);
      }
      const state = getSettingsReader().getSnapshot();
      const outcome = await generateImage({
        backend: getUsableImageBackend(state),
        prompt: input.prompt as string,
        // An empty size lets the request builder of each vendor decide: some backends
        // (Seedream) refuse the 1024x1024 that the OpenAI shape defaults to.
        size: input.size as string | undefined,
        style: (input.style as string) || 'vivid',
        watermark: state.imageGeneration.watermark !== false,
        references: parseReferenceImages(input.reference_images),
      }, {
        readFile: path => (files ? files.readFile(path) : readBinFile(path)),
        // The host's fetch bypasses CORS.
        fetch: async (url, init) => (await getTauriFetch())(url, init),
        stage: operation => runFileOperationStage(files, operation),
      });
      if ('failure' in outcome) return describeImageFailure(outcome.failure);

      const io = files ?? { ensureParentDir, writeFile: writeBinFile };
      await io.ensureParentDir(finalPath);
      await io.writeFile(finalPath, outcome.bytes);
      return describeSavedImage({ path: finalPath, ...outcome });
    } catch (err) {
      return `Error generating image: ${err instanceof Error ? err.message : String(err)}`;
    }
  },
};
