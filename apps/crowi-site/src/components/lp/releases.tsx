import type { Dictionary } from '@/lib/dictionaries';
import type { Locale } from '@/lib/i18n';
import lpLinks from '@/lib/lp-links.json';
import type { ReleaseCard } from '@/lib/release-notes.mjs';
import { Phrases } from './phrases';

const DATE_LOCALE: Record<Locale, string> = { ja: 'ja-JP', en: 'en-US' };

export function Releases({ lang, releases, cards }: { lang: Locale; releases: Dictionary['releases']; cards: ReleaseCard[] }) {
  if (cards.length === 0) return null;
  const formatDate = new Intl.DateTimeFormat(DATE_LOCALE[lang], { dateStyle: 'long', timeZone: 'UTC' });
  return (
    <section id="releases" className="scroll-mt-14 border-t border-[var(--cw-line)] py-20 min-[761px]:py-28">
      <div className="lp-wrap flex flex-col gap-12">
        <div className="flex flex-wrap items-end justify-between gap-6">
          <div>
            <h2 className="lp-h2 mb-3">
              <Phrases text={releases.title} />
            </h2>
            <p className="max-w-[640px] text-[17px] text-[var(--cw-fg-soft)]">{releases.lead}</p>
          </div>
          <a href={lpLinks.external.releases} className="lp-link font-semibold">
            {releases.all}
          </a>
        </div>
        <ol className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,260px),1fr))] gap-4">
          {cards.map((card, index) => (
            <li key={card.version} className="flex min-w-0 flex-col gap-3 rounded-[14px] border border-[var(--cw-line)] p-6">
              <div className="flex items-center justify-between gap-2">
                <time dateTime={card.date} className="text-sm text-[var(--cw-muted)]">
                  {formatDate.format(new Date(card.date))}
                </time>
                {index === 0 && (
                  <span className="rounded-full bg-[var(--cw-ember-strong)] px-2.5 py-0.5 text-xs text-[var(--cw-on-ember)]">{releases.latest}</span>
                )}
              </div>
              <h3 className="text-[19px] font-bold">Crowi {card.version}</h3>
              {/* The notes are written in English, so the sentence taken from them is marked as such on the ja page. */}
              <p className="text-[15px] text-[var(--cw-fg-soft)]" lang={card.summary ? 'en' : undefined}>
                {card.summary ?? releases.fallback}
              </p>
              <a href={card.url} className="lp-link mt-auto font-semibold">
                {releases.more}
              </a>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}
