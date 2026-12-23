import type { Dictionary } from '@/lib/dictionaries';
import type { Locale } from '@/lib/i18n';
import lpLinks from '@/lib/lp-links.json';
import { Phrases } from './phrases';

/* One entry per card of `features.items`, in the same order. */
const ICONS = [
  <g key="collaboration">
    <circle cx="9" cy="8" r="3" />
    <circle cx="17" cy="10" r="2.5" />
    <path d="M3 20c0-3 3-5 6-5s6 2 6 5M14 20c0-2 1.5-3.5 3-3.5s3 1.5 3 3.5" />
  </g>,
  <g key="markdown">
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <path d="M7 15V9l2.5 3L12 9v6M16 9v6M14 13l2 2 2-2" />
  </g>,
  <g key="permissions">
    <rect x="4" y="10" width="16" height="10" rx="2" />
    <path d="M8 10V7a4 4 0 0 1 8 0v3" />
  </g>,
  <g key="search">
    <circle cx="11" cy="11" r="6" />
    <path d="m20 20-4.5-4.5" />
  </g>,
  <g key="history">
    <path d="M12 8v4l3 2" />
    <circle cx="12" cy="12" r="8" />
  </g>,
  <path key="notifications" d="M6 8a6 6 0 0 1 12 0c0 7 3 8 3 8H3s3-1 3-8M10 20a2 2 0 0 0 4 0" />,
];

const PERMISSIONS_CARD = 2;

export function Features({ lang, features }: { lang: Locale; features: Dictionary['features'] }) {
  return (
    <section id="features" className="scroll-mt-14 py-20 min-[761px]:pt-28 min-[761px]:pb-24">
      <div className="lp-wrap flex flex-col gap-14">
        <div className="max-w-[720px]">
          <p className="lp-eyebrow">{features.eyebrow}</p>
          <h2 className="lp-h2 mt-3 mb-4">
            <Phrases text={features.title} />
          </h2>
          <p className="text-[17px] text-[var(--cw-fg-soft)]">{features.lead}</p>
        </div>
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,300px),1fr))] gap-5">
          {features.items.map((item, index) => (
            <article key={item.title} className="flex min-w-0 flex-col gap-3 rounded-[14px] border border-[var(--cw-line)] p-7">
              <svg className="size-7" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden focusable="false">
                {ICONS[index]}
              </svg>
              <h3 className="text-[19px] font-bold">
                {index === PERMISSIONS_CARD ? (
                  <a href={`/${lang}/docs/${lpLinks.docs.permissions}`} className="lp-link underline">
                    <Phrases text={item.title} />
                  </a>
                ) : (
                  <Phrases text={item.title} />
                )}
              </h3>
              <p className="text-[15px] text-[var(--cw-fg-soft)]">{item.body}</p>
            </article>
          ))}
        </div>
      </div>
    </section>
  );
}
