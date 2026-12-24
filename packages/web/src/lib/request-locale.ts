import 'server-only';
import { baseLocale, isLocale, type Locale, overwriteGetLocale } from '@paraglide/runtime.js';
import { headers } from 'next/headers';
import { cache } from 'react';
import { PARAGLIDE_LOCALE_HEADER } from '@/proxy';

const requestStore = cache((): { locale: Locale } => ({ locale: baseLocale }));

// One Node process renders every viewer's request, so what `getLocale` answers must be
// looked up per request and never assigned globally.
overwriteGetLocale(() => requestStore().locale);

/**
 * Make `m[...]` in Server Components answer in the viewer's language for the rest of this
 * request. Every page that renders a message on the server must await this first: a
 * client-side navigation renders the page alone, without the root layout.
 */
export async function initRequestLocale(): Promise<Locale> {
  // paraglideMiddleware's AsyncLocalStorage doesn't survive `NextResponse.next()`, so
  // proxy.ts forwards the locale it resolved as a header.
  const headerLocale = (await headers()).get(PARAGLIDE_LOCALE_HEADER);
  const locale = headerLocale && isLocale(headerLocale) ? headerLocale : baseLocale;
  requestStore().locale = locale;
  return locale;
}
