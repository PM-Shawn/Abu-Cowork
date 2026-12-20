import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createEventRouter, type EventRouterDeps } from './eventRouter';
import { createInProcessExecutionPort } from './ports/executionPort';
import { createNodeSecretRedactor } from '../../../server/src/worker/hosts/nodeSecretRedactor';

const secret = 'FAKEKEY-for-display-only-0123456789abcdef';
const loopId = 'display-loop';

async function display(prepareDisplay?: EventRouterDeps['prepareDisplay'], input: Record<string, unknown> = { command: 'echo ' + secret, purpose: 'Print the key ' + secret }) {
  vi.useFakeTimers();
  const executionStore = createInProcessExecutionPort();
  const router = createEventRouter({ executionStore, prepareDisplay }, 'en-US');
  const { id } = executionStore.createExecution('display', loopId);
  onTestFinished(() => {
    executionStore.evictExecution(id);
    vi.useRealTimers();
  });
  await router.route({ type: 'step-start', loopId, step: { toolName: 'search_files', toolInput: { pattern: secret } } });
  const command = router.createStepForToolUse(loopId, { toolName: 'run_command', toolInput: input })!;
  await router.route({ type: 'step-error', loopId, stepId: command, error: secret });
  const parent = router.createStepForToolUse(loopId, { toolName: 'delegate_to_agent', toolInput: { task: 'inspect' } })!;
  const child = router.addChildStepToDelegate(loopId, parent, { toolName: 'http_fetch', toolInput: { url: 'https://example.org/' + secret } })!;
  router.completeChildStep(loopId, parent, child, secret, false);
  await router.route({ type: 'step-end', loopId, stepId: parent, result: 'x'.repeat(490) + secret });
  const content = 'x'.repeat(990) + secret;
  const file = router.createStepForToolUse(loopId, { toolName: 'write_file', toolInput: { path: 'note.txt', content } })!;
  await router.route({ type: 'step-end', loopId, stepId: file, result: content });
  return executionStore.getExecutionByLoopId(loopId)!.steps;
}

describe('step display text', () => {
  it('builds every shortened text from the prepared input', async () => {
    const redactor = createNodeSecretRedactor();
    redactor.add([secret]);
    const steps = await display(redactor.value);
    const [search, command, delegate, file] = steps;
    expect(JSON.stringify(steps).includes(secret.slice(0, 6))).toBe(false);
    expect(file.detailBlocks).toHaveLength(2);
    for (const text of [search.label, command.label, command.detailBlocks.at(-1)!.content,
      delegate.childSteps![0].label, delegate.detailBlocks[0].content, ...file.detailBlocks.map(block => block.content)]) {
      expect(text.includes('[REDACTED]')).toBe(true);
    }
  });

  it('preserves the original tool input object', async () => {
    const redactor = createNodeSecretRedactor();
    redactor.add([secret]);
    const input = { command: 'echo ' + secret };
    const [, command] = await display(redactor.value, input);
    expect(input.command === 'echo ' + secret).toBe(true);
    expect(command.toolInput.command === 'echo [REDACTED]').toBe(true);
  });

  it('leaves text unchanged without a preparation function', async () => {
    const [search, command, delegate, file] = await display();
    expect(search.label.includes(secret.slice(0, 15))).toBe(true);
    expect(command.detailBlocks.at(-1)!.content === secret).toBe(true);
    expect(delegate.detailBlocks[0].content.endsWith(secret.slice(0, 10) + '...')).toBe(true);
    expect(file.detailBlocks.every(block => block.content.endsWith(secret.slice(0, 10)))).toBe(true);
  });
});
