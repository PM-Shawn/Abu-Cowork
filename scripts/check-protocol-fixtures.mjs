import { readdirSync } from 'node:fs';
import { events, futureHttp, futureMethods, methods, notificationMethods, PROTOCOL_VERSION } from '../protocol/src/index.ts';

const directory = process.argv[2] ?? new URL(`../protocol/fixtures/v${PROTOCOL_VERSION}/`, import.meta.url);
const filesAt = dir => readdirSync(dir, { withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => entry.name);
const files = new Set(filesAt(directory));
// Only unchanged RPC examples may be supplied by the previous version.
if (!process.argv[2] && PROTOCOL_VERSION === 2) {
  const required = new Set(['pair.register.request.json', 'library.push.request.json', 'library.push.response.json',
    'library.pull.response.json', 'migration.apply.request.json', 'migration.apply.response.json']);
  for (const name of filesAt(new URL('../protocol/fixtures/v1/', import.meta.url))) {
    if (!name.startsWith('session.hello.') && !required.has(name)) files.add(name);
  }
}
const expected = [
  ...Object.keys({ ...methods, ...futureMethods, ...futureHttp }).flatMap((name) => notificationMethods.has(name)
    ? [`${name}.request.json`]
    : [`${name}.request.json`, `${name}.response.json`]),
  ...Object.keys(events).map((name) => `${name}.event.json`),
];
const missing = expected.filter((file) => !files.has(file)).sort();

if (missing.length > 0) {
  console.error(`Missing protocol fixtures:\n${missing.join('\n')}`);
  process.exitCode = 1;
}
