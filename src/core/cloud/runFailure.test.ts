import { afterEach, expect, it } from 'vitest';
import { runFailureReason } from '@abu/protocol';
import { getLanguageSetting, setLanguage } from '@/i18n';
import { automationErrorText, runFailureText } from './runFailure';

const previous = getLanguageSetting();
afterEach(() => setLanguage(previous));

it('words every reason the server names in both interface languages', () => {
  const worded = (language: 'zh-CN' | 'en-US') => {
    setLanguage(language);
    return runFailureReason.options.map(runFailureText);
  };
  const chinese = worded('zh-CN');
  const english = worded('en-US');
  expect(new Set(chinese).size).toBe(runFailureReason.options.length);
  expect(new Set(english).size).toBe(runFailureReason.options.length);
  expect(chinese.every(text => /\p{Script=Han}/u.test(text))).toBe(true);
  expect(english.some(text => /\p{Script=Han}/u.test(text))).toBe(false);
  expect(automationErrorText('watchPermissionDenied')).toBe(english[runFailureReason.options.indexOf('watchPermissionDenied')]);
});

it('shows the start of an error the server wrote in its own words', () => {
  expect(automationErrorText('The run could not start: the worker exited with code 1')).toBe('The run could not start: the w');
});
