import { expect, it } from 'vitest';
import { events, methods } from '@abu/protocol';
import ready from '../../../protocol/fixtures/v1/handoff.ready.event.json';
import sent from '../../../protocol/fixtures/v1/handoff.toCloud.request.json';
import { packConversation } from './handoff';

it('carries the four conversation files, goal, plan and autonomy and checks the receiving format', () => {
  const packet = methods['handoff.toCloud'].params.parse(sent.params).package;
  expect(packConversation(packet)).toEqual(packet);
  expect(() => packConversation({ ...packet, formatVersion: 2 })).toThrow();
  expect(() => packConversation({ ...packet, continuation: {} })).toThrow();
  expect(events['handoff.ready'].parse(ready.params.payload)).toMatchObject({
    deviceId: 'device-1', requestId: ready.params.payload.requestId, package: { formatVersion: 1 },
  });
});
