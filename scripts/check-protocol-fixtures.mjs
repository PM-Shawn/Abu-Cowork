import { readdirSync } from 'node:fs';
import { events, futureHttp, futureMethods, methods, notificationMethods, PROTOCOL_VERSION } from '../protocol/src/index.ts';

const directory = process.argv[2] ?? new URL(`../protocol/fixtures/v${PROTOCOL_VERSION}/`, import.meta.url);
const files = new Set(readdirSync(directory, { withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => entry.name));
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
