import type { Dictionary } from '@/lib/dictionaries';
import type { Locale } from '@/lib/i18n';
import lpLinks from '@/lib/lp-links.json';
import { Phrases } from './phrases';

export function SelfHosted({ lang, start }: { lang: Locale; start: Dictionary['start'] }) {
  const { card, encryption } = start;
  return (
    <section id="start" className="scroll-mt-14 border-t border-[var(--cw-line)] py-20 min-[761px]:py-28">
      <div className="lp-wrap grid grid-cols-[repeat(auto-fit,minmax(min(100%,420px),1fr))] items-center gap-14">
        <div className="flex min-w-0 flex-col gap-5">
          <p className="lp-eyebrow">{start.eyebrow}</p>
          <h2 className="lp-h2">
            <Phrases text={start.title} />
          </h2>
          <p className="text-[17px] text-[var(--cw-fg-soft)]">{start.lead}</p>
          <div className="max-w-[360px] rounded-xl border border-[var(--cw-line)] p-4">
            <h3 className="font-semibold">
              <Phrases text={encryption.title} />
            </h3>
            <p className="text-sm text-[var(--cw-muted)]">{encryption.body}</p>
          </div>
        </div>

        <div className="min-w-0 overflow-clip rounded-2xl border border-[var(--cw-line)] shadow-[0_30px_60px_-40px_rgb(30_47_49/0.4)]">
          <h3 className="border-b border-[var(--cw-line)] px-5 py-3.5 text-[13px] font-semibold text-[var(--cw-fg-soft)]">
            <Phrases text={card.title} />
          </h3>
          <ol className="px-6 py-5.5 text-[13px] leading-[2]">
            {card.steps.map((step, index) => (
              <li key={step.comment}>
                <p className="font-mono text-[var(--cw-muted)]"># {step.comment}</p>
                {step.command && (
                  <code className="block font-mono [overflow-wrap:anywhere]">{step.command.replace('{compose}', lpLinks.external.compose)}</code>
                )}
                {index === 0 && (
                  <p className="my-1 leading-[1.7]">
                    <a href={`/${lang}/docs/${lpLinks.docs.install}`} className="lp-link underline [overflow-wrap:anywhere]">
                      {card.docsLink}
                    </a>
                  </p>
                )}
              </li>
            ))}
          </ol>
        </div>
      </div>
    </section>
  );
}
