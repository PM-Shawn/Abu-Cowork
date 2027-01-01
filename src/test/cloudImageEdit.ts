import type { ImageEditRequest } from '@/types/media';

/** The edit of an image that the message `messageId` of a cloud task submits, with its one picture in `folder`. */
export function cloudImageEdit(messageId: string, sha256: string, { conversationId = 'cloud-1', folder = `/workspace/.abu-attachments/${messageId}` } = {}): ImageEditRequest {
  return {
    schemaVersion: 1, id: messageId, scope: 'local', conversationId, messageId, sourceArtifactId: 'image', sourceCaptureId: 'capture',
    sourceDigest: sha256, prompt: 'Make it green', comments: [], markup: [], region: [], backendId: 'images', capabilityVersion: '1',
    attachmentRefs: [{
      kind: 'source', mimeType: 'image/png', width: 8, height: 8, byteLength: 3,
      fileRef: { originalPath: `${folder}/image-edit-source.png`, captureId: 'capture', contentDigest: sha256 },
    }],
  };
}
