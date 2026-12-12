import { createInterface } from 'node:readline';

const replies = createInterface({ input: process.stdin });
const params = { input: { action: 'complete', summary: 'Done', evidence: ['Report'] } };
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 'complete', method: 'goal.manage', params }) + '\n');
for await (const line of replies) {
  process.stderr.write(line);
  process.exit(0);
}
