export function programEntries(cpu: 'x64' | 'arm64'): string[];
export function bundlePrograms(program: string, release?: { cn: string; global: string; key: string }): Promise<void>;
export function releaseManifest(
  release: {
    version: string; imageVersion: string;
    files: Record<string, { sha256: string; size: number; version: string }>;
    containers: Record<string, { server: string; task: string; connector: string }> | undefined;
  },
  issuedAt: Date,
): Buffer;
export function sharpLockedPackages(
  packages?: Record<string, { version?: string; resolved?: string; integrity?: string; dependencies?: Record<string, string> }>,
): string[];
export function bundleSharp(
  program: string,
  cpu: 'x64' | 'arm64',
  directory: string,
  options?: {
    packages?: Record<string, { version?: string; resolved?: string; integrity?: string; dependencies?: Record<string, string> }>;
    download?: (url: string, destination: string) => void;
  },
): Promise<void>;
export function assertConfinedFile(rootDir: string, relativePath: string, label: string): string;
export function checkSharp(program: string, cpu: 'x64' | 'arm64'): Promise<void>;
export function checkReleaseText(text: string, name: string): void;
export function validateEnvctl(path: string, cpu: 'x64' | 'arm64'): void;
export function validateLima(path: string, cpu: 'x64' | 'arm64'): void;
export function supportsMacOS135(loads: string): boolean;
export function prepareGuestImages(
  template: { images: Array<{ arch: string; location: string; digest: string }> },
  assets: string,
  output: string,
  base: string,
): Promise<string[]>;
