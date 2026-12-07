import type { Dictionary } from '@/lib/dictionaries';
import { type Locale, localeLabels, locales } from '@/lib/i18n';
import lpLinks from '@/lib/lp-links.json';

/* The union inferred from ja.json lacks some of these keys on some members, so the link is read through this shape. */
type LinkRef = { label: string; docs?: string; external?: string; anchor?: string };

function hrefOf(lang: Locale, link: LinkRef): string {
  if (link.docs) return `/${lang}/docs/${lpLinks.docs[link.docs as keyof typeof lpLinks.docs]}`;
  if (link.external) return lpLinks.external[link.external as keyof typeof lpLinks.external];
  return `#${link.anchor}`;
}

export function LpFooter({ lang, footer }: { lang: Locale; footer: Dictionary['footer'] }) {
  return (
    <footer className="border-t border-[var(--cw-line)] pt-14 pb-10">
      <div className="lp-wrap flex flex-wrap justify-between gap-10">
        <div className="flex max-w-80 flex-col gap-3">
          <p className="text-fd-primary text-lg font-semibold tracking-tight">Crowi</p>
          <p className="text-sm text-[var(--cw-muted)]">{footer.tagline}</p>
        </div>
        <div className="flex flex-wrap gap-x-14 gap-y-8 text-sm">
          {footer.groups.map((group) => (
            <div key={group.title} className="flex flex-col gap-2.5">
              <p className="font-semibold">{group.title}</p>
              <ul className="flex flex-col gap-2.5">
                {group.links.map((link: LinkRef) => (
                  <li key={link.label}>
                    <a href={hrefOf(lang, link)} className="lp-link" {...(link.external ? { target: '_blank', rel: 'noreferrer' } : {})}>
                      {link.label}
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </div>
      <div className="lp-wrap mt-10 flex flex-wrap gap-x-2 text-[13px] text-[var(--cw-muted)]">
        <p>{footer.copyright}</p>
        <span aria-hidden="true">·</span>
        <nav aria-label={footer.languageLabel} className="flex gap-2">
          {locales
            .filter((locale) => locale !== lang)
            .map((locale) => (
              <a key={locale} href={`/${locale}/`} hrefLang={locale} lang={locale} className="lp-link underline">
                {localeLabels[locale]}
              </a>
            ))}
        </nav>
      </div>
    </footer>
  );
}
