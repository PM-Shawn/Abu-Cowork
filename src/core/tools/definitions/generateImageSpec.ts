import type { ToolDefinition } from '../../../types';
import { TOOL_NAMES } from '../toolNames';

/** `generate_image` as the model sees it. `defaultPlace` is where a picture goes when the call names no path. */
export function createGenerateImageSpec(defaultPlace: string): Omit<ToolDefinition, 'execute'> {
  return {
    name: TOOL_NAMES.GENERATE_IMAGE,
    description: 'Generate an image from a text description, using the default image-generation backend configured in Settings → Image Generation. Use when the user asks to generate photorealistic images, illustrations, logos, etc. Pass reference_images to edit, restyle, extend or combine existing images (image-to-image); reference images are only supported when the backend is Volcengine Seedream. For Seedream 5.0 pro/flash the size can also be a tier: 1K, 1.5K or 2K. For charts and data visualizations, output an HTML code block directly. Returns the saved image file path and displays the image inline.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Text description of the image to generate' },
        size: { type: 'string', description: 'Optional image size — the accepted values depend on the backend (e.g. 1024x1024 or 2048x2048). For Seedream 5.0 pro/flash use 1K, 1.5K or 2K (default 2K) and describe the aspect ratio in the prompt. Omit to use the backend\'s own default.' },
        style: { type: 'string', description: 'Image style: vivid or natural (default: vivid)' },
        save_path: { type: 'string', description: `Optional absolute path to save the image. If not provided, saves to ${defaultPlace}.` },
        reference_images: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional reference images (up to 10 for Seedream 5.0 pro/flash, up to 14 for 5.0 lite/4.5/4.0): absolute local file paths (under 20 MB each; compress or resize larger ones with process_image first) or http(s) URLs. Use when the user wants to edit, restyle, extend or combine existing images, including images the user attached (their file paths are given in the conversation) and images you generated earlier. The backend refers to them as image 1, image 2, ... in array order, so the prompt can say e.g. "put the product from image 1 into the scene of image 2". The prompt should describe the desired output, not repeat the reference.',
        },
      },
      required: ['prompt'],
    },
    isConcurrencySafe: false,
  };
}
