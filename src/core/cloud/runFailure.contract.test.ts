import { afterEach, expect, it } from 'vitest';
import { events } from '@abu/protocol';
import failed from '../../../protocol/fixtures/v1/failed/run.state.event.json';
import { getLanguageSetting, setLanguage } from '@/i18n';
import { runFailureText } from './runFailure';

const previous = getLanguageSetting();
afterEach(() => setLanguage(previous));

it('words the v1 failure reason of a cloud run in the interface language of this desktop', () => {
  const { reason } = events['run.state'].parse(failed.params.payload);
  setLanguage('zh-CN');
  expect(runFailureText(reason!)).toBe('请先在电脑上连接这台服务器，并把设置带到云端。');
  setLanguage('en-US');
  expect(runFailureText(reason!)).toBe('Connect this server from your computer and bring your settings to the cloud first.');
});
