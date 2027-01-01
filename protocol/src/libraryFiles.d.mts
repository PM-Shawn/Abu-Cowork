export const MAX_LIBRARY_FILE_BYTES: number;
export function isPlainPathSegment(segment: string): boolean;
export function libraryCategory(path: string): 'memory' | 'skills' | 'agents' | 'soul' | undefined;
export function isPortableName(name: string): boolean;
export function validMemoryFilename(name: string): boolean;
export function portablePathKey(path: string): string;
