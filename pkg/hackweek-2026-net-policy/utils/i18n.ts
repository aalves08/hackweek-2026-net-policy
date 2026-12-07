import { useStore } from 'vuex';

export type Translate = (key: string, args?: Record<string, unknown>) => string;

/**
 * Shell installs a global `t` that HTML-escapes its output. That is correct for the
 * `v-t` directive (which assigns to innerHTML) but wrong inside a mustache, where an
 * apostrophe renders as `&#39;`. This shadows it with the non-escaping store getter.
 */
export function useTranslation(): Translate {
  const store = useStore();

  return (key, args) => store.getters['i18n/t'](key, args);
}
