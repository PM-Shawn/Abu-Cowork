import enUS from '@/i18n/locales/en-US';
import zhCN from '@/i18n/locales/zh-CN';
import type { LanguageSetting, SupportedLocale, TranslationDict } from '@/i18n/types';

// The daemon's replacement for `src/i18n/index.ts` in the server bundle: the real module
// imports React and resolves 'system' from the browser. The daemon writes its texts in
// the language of the settings the desktop synced, which carry a resolved locale.

const locales: Record<SupportedLocale, TranslationDict> = { 'zh-CN': zhCN, 'en-US': enUS };
let current: SupportedLocale | undefined;

export function setLanguage(setting: LanguageSetting): void {
  if (setting !== 'zh-CN' && setting !== 'en-US') throw new Error(`The server needs a resolved language, got "${setting}"`);
  current = setting;
}

export function getLocale(): SupportedLocale {
  if (!current) throw new Error('The server language is not set');
  return current;
}

export function getI18n(): TranslationDict {
  return locales[getLocale()];
}

/** Same substitution as `src/i18n/index.ts` `format`. */
export function format(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (_, key) => String(values[key] ?? `{${key}}`));
}
