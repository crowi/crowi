import type { Dictionary } from '@/lib/dictionaries';
import type { Locale } from '@/lib/i18n';
import lpLinks from '@/lib/lp-links.json';
import { Phrases } from './phrases';

const DIFF_LINE_CLASS: Record<string, string> = { del: 'lp-diff-del', add: 'lp-diff-add' };

/** A search hit is `<path> — <excerpt>`; the excerpt is the dimmed part. */
function CliOutput({ text }: { text: string }) {
  const at = text.indexOf(' — ');
  if (at === -1) return text;
  return (
    <>
      {text.slice(0, at)}
      <span className="text-[var(--cw-trust-dim)]">{text.slice(at)}</span>
    </>
  );
}

export function Trust({ lang, trust }: { lang: Locale; trust: Dictionary['trust'] }) {
  const { diff, cli } = trust;
  return (
    <section id="ai" className="lp-trust scroll-mt-14 py-20 min-[761px]:py-28">
      <div className="lp-wrap grid grid-cols-[repeat(auto-fit,minmax(min(100%,420px),1fr))] items-center gap-14">
        <div className="flex min-w-0 flex-col gap-5">
          <p className="lp-eyebrow">{trust.eyebrow}</p>
          <h2 className="lp-h2">
            <Phrases text={trust.title} />
          </h2>
          <p className="text-[17px] text-[var(--cw-trust-soft)]">{trust.lead}</p>
          <ol className="flex flex-col gap-3.5 text-[15px]">
            {trust.steps.map((step, index) => (
              <li key={step} className="flex gap-3.5">
                <span aria-hidden className="inline-flex size-6.5 shrink-0 items-center justify-center rounded-full border border-white/30 text-[13px]">
                  {index + 1}
                </span>
                {step}
              </li>
            ))}
          </ol>
          <div className="flex flex-wrap gap-3">
            <a
              href={`/${lang}/docs/${lpLinks.docs.mcp}`}
              className="inline-flex min-h-12 items-center rounded-[10px] bg-white px-5.5 font-semibold text-[var(--cw-trust-bg)]"
            >
              {trust.ctaMcp}
            </a>
            <a
              href={`/${lang}/docs/${lpLinks.docs.cli}`}
              className="inline-flex min-h-12 items-center rounded-[10px] border border-white/30 px-5.5 font-semibold"
            >
              {trust.ctaCli}
            </a>
          </div>
        </div>

        <div className="flex min-w-0 flex-col gap-4">
          <div className="lp-trust-card overflow-clip rounded-[14px]">
            <div className="flex flex-wrap justify-between gap-3 border-b border-[var(--cw-trust-line)] px-4.5 py-3 text-[13px] text-[var(--cw-trust-soft)]">
              <span className="[overflow-wrap:anywhere]">{diff.header[0]}</span>
              <span>{diff.header[1]}</span>
            </div>
            <div className="px-4.5 py-3.5 font-mono text-[13px] leading-[1.9] whitespace-pre-wrap [overflow-wrap:anywhere]">
              {diff.lines.map((line) => (
                <div key={line.text} className={DIFF_LINE_CLASS[line.kind]}>
                  {line.text}
                </div>
              ))}
            </div>
            <div className="flex justify-end border-t border-[var(--cw-trust-line)] px-4.5 py-3">
              <span className="inline-flex min-h-8.5 items-center rounded-lg border border-white/25 px-3.5 text-[13px]">{diff.action}</span>
            </div>
          </div>
          <div className="lp-trust-card rounded-[14px] px-5 py-4.5 font-mono text-[13px] leading-[1.8] whitespace-pre-wrap [overflow-wrap:anywhere]">
            {cli.lines.map((line, index) => (
              <div key={line.text} className={line.kind === 'out' ? undefined : `text-[var(--cw-trust-dim)] ${index > 0 ? 'mt-2' : ''}`}>
                {line.kind === 'out' ? <CliOutput text={line.text} /> : line.text}
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
