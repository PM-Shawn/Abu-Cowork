import { z } from 'zod';

export function isExactBrowserPermissionOrigin(origin: string): boolean {
  if (!URL.canParse(origin)) return false;
  const url = new URL(origin);
  return (url.protocol === 'https:' || url.protocol === 'http:') && !url.hostname.endsWith('.') && url.origin === origin;
}

const origin = z.string().refine(isExactBrowserPermissionOrigin);
const decision = z.enum(['allow', 'ask', 'deny']);
const override = z.enum(['inherit', ...decision.options]);
const overrides = z.strictObject({ browse: override, upload: override, script: override });

export const browserPermissionConfigSchema = z.strictObject({
  schemaVersion: z.literal(2),
  defaults: z.strictObject({ browse: decision, upload: decision, script: decision }),
  sites: z.record(origin, overrides.extend({ blocked: z.boolean() })),
  embeddedSites: z.record(origin, z.record(origin, overrides)).default({}),
});
