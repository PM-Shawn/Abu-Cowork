import { describe, expect, it } from 'vitest';
import { offeredThinkingEfforts, resolveThinkingControl, type ThinkingControl } from './thinkingControl';
import type { ThinkingProtocol } from '../modelCapabilities';
import type { ThinkingFormat } from './families';

const control = (
  bareId: string,
  protocol: ThinkingProtocol,
  extra: { format?: ThinkingFormat; adapter?: 'claude' | 'openai-compatible' | 'ollama'; withTools?: boolean; stripped?: boolean } = {},
): ThinkingControl => resolveThinkingControl({
  bareId,
  protocol,
  format: extra.format ?? 'openai',
  adapter: extra.adapter,
  reasoningEffortWithTools: extra.withTools ?? true,
  reasoningStripped: extra.stripped ?? false,
});
const offered = (...args: Parameters<typeof control>) => offeredThinkingEfforts(control(...args));

describe('thinking control: what a pick can do per model and wire', () => {
  describe('Claude (Anthropic wire)', () => {
    const alwaysOn: ThinkingControl = { kind: 'anthropic-adaptive', off: null };
    const disabled: ThinkingControl = { kind: 'anthropic-adaptive', off: 'disabled' };
    const betweenTools: ThinkingControl = { kind: 'anthropic-adaptive', off: 'between_tools' };
    const omit: ThinkingControl = { kind: 'anthropic-adaptive', off: 'omit' };
    const budget: ThinkingControl = { kind: 'anthropic-budget' };
    const withOff = ['off', 'low', 'high', 'max'];
    const withoutOff = ['low', 'high', 'max'];

    // The control is asserted next to the levels: the budget control and the adaptive ones that
    // can be turned off offer the same four levels, so the levels alone do not show the class.
    it.each([
      ['claude-fable-5', alwaysOn, withoutOff],
      ['claude-fable-5-2', alwaysOn, withoutOff],
      ['claude-mythos-5', alwaysOn, withoutOff],
      ['claude-opus-5-5', alwaysOn, withoutOff],
      ['claude-opus-5.5', alwaysOn, withoutOff],
      ['claude-opus-5', disabled, withOff],
      ['claude-sonnet-5', disabled, withOff],
      ['claude-sonnet-5-5', betweenTools, withOff],
      ['claude-haiku-5-5', disabled, withOff],
      ['claude-opus-4-7', omit, withOff],
      ['claude-opus-4-8', omit, withOff],
      ['claude-opus-4-6', budget, withOff],
      ['claude-sonnet-4-5', budget, withOff],
    ])('%s is steered by %j and offers %j', (id, expected, levels) => {
      expect(control(id, 'anthropic', { adapter: 'claude' })).toEqual(expected);
      expect(offered(id, 'anthropic', { adapter: 'claude' })).toEqual(levels);
    });

    // A dated snapshot id is the same model as its alias. The date stamp starts with "-digit"
    // like a minor version, which is what the Opus 5 / Opus 5.5 rules tell apart. The protocol is
    // the one the capabilities resolve for the id (`false` for a Sonnet outside the model table).
    it.each([
      ['claude-opus-5-20261001', 'claude-opus-5', 'anthropic', disabled],
      ['claude-sonnet-5-20261001', 'claude-sonnet-5', false, disabled],
      ['claude-opus-5-5-20261001', 'claude-opus-5-5', 'anthropic', alwaysOn],
      ['claude-opus-5.5-20261001', 'claude-opus-5-5', 'anthropic', alwaysOn],
      ['claude-sonnet-5-5-20261001', 'claude-sonnet-5-5', false, betweenTools],
      ['claude-haiku-5-5-20261001', 'claude-haiku-5-5', false, disabled],
      ['claude-fable-5-20261001', 'claude-fable-5', 'anthropic', alwaysOn],
      ['claude-fable-5-2-20261001', 'claude-fable-5-2', 'anthropic', alwaysOn],
      ['claude-opus-4-8-20260601', 'claude-opus-4-8', 'anthropic', omit],
      ['claude-opus-4-1-20250805', 'claude-opus-4-1', 'anthropic', budget],
      ['claude-opus-4-20250514', 'claude-opus-4', 'anthropic', budget],
      ['claude-sonnet-4-5-20250929', 'claude-sonnet-4-5', 'anthropic', budget],
      // The stamp is not always last: Bedrock appends a revision to it.
      ['claude-opus-5-20261001-v1:0', 'claude-opus-5', 'anthropic', disabled],
    ] as const)('dated id %s is classified like %s', (dated, alias, protocol, expected) => {
      expect(control(dated, protocol, { adapter: 'claude' })).toEqual(expected);
      expect(control(dated, protocol, { adapter: 'claude' })).toEqual(control(alias, protocol, { adapter: 'claude' }));
    });

    it('says how each model is steered and what turns it off', () => {
      expect(control('claude-fable-5', 'anthropic')).toEqual({ kind: 'anthropic-adaptive', off: null });
      expect(control('claude-opus-5', 'anthropic')).toEqual({ kind: 'anthropic-adaptive', off: 'disabled' });
      expect(control('claude-opus-5-5', 'anthropic')).toEqual({ kind: 'anthropic-adaptive', off: null });
      expect(control('claude-sonnet-5-5', 'anthropic')).toEqual({ kind: 'anthropic-adaptive', off: 'between_tools' });
      expect(control('claude-opus-4-7', 'anthropic')).toEqual({ kind: 'anthropic-adaptive', off: 'omit' });
      expect(control('claude-sonnet-4-5', 'anthropic')).toEqual({ kind: 'anthropic-budget' });
    });

    it('a Claude model that does not think carries nothing', () => {
      expect(control('claude-3-haiku-20240307', false)).toEqual({ kind: 'none' });
    });

    it('is not offered through an OpenAI-compatible provider or a gateway dialect: the adapter writes none of it', () => {
      expect(offered('claude-opus-5', 'anthropic', { adapter: 'openai-compatible' })).toEqual([]);
      expect(offered('claude-opus-5', 'anthropic', { format: 'openrouter' })).toEqual([]);
    });

    it('is not offered once the thinking field is stripped', () => {
      expect(offered('claude-opus-5', 'anthropic', { stripped: true })).toEqual([]);
    });
  });

  describe('OpenAI reasoning_effort', () => {
    it.each([
      ['gpt-5.1', ['off', 'low', 'high']],
      ['gpt-5.2', ['off', 'low', 'high', 'max']],
      ['gpt-5.5-mini', ['off', 'low', 'high', 'max']],
      ['gpt-5', ['low', 'high']],
      ['gpt-5-mini', ['low', 'high']],
      ['o3', ['low', 'high']],
    ])('%s offers %j', (id, levels) => {
      expect(offered(id, 'openai-reasoning', { adapter: 'openai-compatible' })).toEqual(levels);
    });

    it('offers nothing where the profile drops reasoning_effort next to tools (gpt-5.5 agent turns)', () => {
      expect(offered('gpt-5.5', 'openai-reasoning', { withTools: false })).toEqual([]);
    });

    it('is not offered through the Anthropic adapter', () => {
      expect(offered('gpt-5.1', 'openai-reasoning', { adapter: 'claude' })).toEqual([]);
    });
  });

  describe('switch formats', () => {
    it('DeepSeek has levels as well as the switch', () => {
      expect(offered('deepseek-flash', 'uncontrollable', { format: 'deepseek' })).toEqual(['off', 'low', 'high', 'max']);
    });
    it.each(['qwen', 'zai', 'qwen-chat-template', 'kimi'] as const)('%s is a plain switch: off and one on', (format) => {
      expect(offered('some-model', 'uncontrollable', { format })).toEqual(['off', 'high']);
    });
    it('Ollama takes `think: false` and nothing else', () => {
      expect(offered('qwen3', 'uncontrollable', { adapter: 'ollama' })).toEqual(['off', 'high']);
      expect(offered('llama3', false, { adapter: 'ollama' })).toEqual([]);
    });
    it('a model that does not reason carries nothing, and an unknown reasoning model on the plain format has no knob', () => {
      expect(offered('gpt-4o', false, { format: 'deepseek' })).toEqual([]);
      expect(offered('my-reasoner', 'uncontrollable')).toEqual([]);
    });
  });
});
