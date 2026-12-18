// SPDX-License-Identifier: AGPL-3.0-only
export function selectLocale(serverLocale, browserLocale = '') {
  if (serverLocale === 'en' || serverLocale === 'zh-CN') return serverLocale;
  return /^zh(?:-|$)/i.test(browserLocale) ? 'zh-CN' : 'en';
}

export function browserPreference(locale) {
  try {
    if (locale === undefined) {
      const stored = localStorage.getItem('console.locale');
      return stored === 'en' || stored === 'zh-CN' ? stored : null;
    }
    localStorage.setItem('console.locale', locale);
  } catch {
    // 隐私模式可能拒绝持久化，本页仍可使用当前选择。
  }
}

export function createTranslator(dictionary) {
  return (key, values = {}) => {
    const phrase = dictionary[key] ?? key;
    return phrase.replace(/\{(\w+)\}/g, (match, name) => values[name] ?? match);
  };
}

export async function loadTranslator(locale) {
  const response = await fetch(new URL(
    locale === 'zh-CN' ? './i18n/zh-CN.json' : './i18n/en.json', import.meta.url,
  ));
  if (!response.ok) throw new Error('i18n');
  return createTranslator(await response.json());
}
