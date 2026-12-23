import type { Metadata } from 'next';
import { type Locale, locales } from './i18n';

const OG_LOCALE: Record<Locale, string> = { ja: 'ja_JP', en: 'en_US' };

// The cards are rendered from the landing page's hero copy by scripts/generate-og-images.mjs.
const OG_IMAGE_ALT: Record<Locale, string> = {
  ja: 'Crowi — Markdown は、人間と AI の共通言語。',
  en: 'Crowi — Markdown is the common language of humans and AI.',
};

/**
 * Open Graph, Twitter card and hreflang metadata for one page. Next replaces a parent's `openGraph` and `twitter`
 * objects instead of merging them, so every page passes the full set. `paths` holds the page's URL path per locale,
 * only for the locales the page exists in.
 */
export function socialMetadata({
  lang,
  title,
  description,
  paths,
  type = 'website',
}: {
  lang: Locale;
  title: string;
  description?: string;
  paths: Partial<Record<Locale, string>>;
  type?: 'website' | 'article';
}): Pick<Metadata, 'alternates' | 'openGraph' | 'twitter'> {
  const image = { url: `/og/${lang}.png`, width: 1200, height: 630, alt: OG_IMAGE_ALT[lang] };
  const others = locales.filter((locale) => locale !== lang && paths[locale]);
  return {
    alternates: { canonical: paths[lang], languages: Object.fromEntries(locales.flatMap((locale) => (paths[locale] ? [[locale, paths[locale]]] : []))) },
    openGraph: {
      title,
      description,
      url: paths[lang],
      siteName: 'Crowi',
      locale: OG_LOCALE[lang],
      alternateLocale: others.map((locale) => OG_LOCALE[locale]),
      type,
      images: [image],
    },
    twitter: { card: 'summary_large_image', title, description, images: [image] },
  };
}
