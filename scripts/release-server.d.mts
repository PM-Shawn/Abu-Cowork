export function programEntries(cpu: 'x64' | 'arm64'): string[];
export function bundlePrograms(program: string, release?: { cn: string; global: string; key: string }): Promise<void>;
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
