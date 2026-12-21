import type { Dictionary } from '@/lib/dictionaries';
import { Phrases } from './phrases';

export function UseCases({ useCases }: { useCases: Dictionary['useCases'] }) {
  return (
    <section id="usecases" className="scroll-mt-14 py-20 min-[761px]:pt-28 min-[761px]:pb-24">
      <div className="lp-wrap flex flex-col gap-12">
        <div className="max-w-[720px]">
          <p className="lp-eyebrow">{useCases.eyebrow}</p>
          <h2 className="lp-h2 mt-3 mb-4">
            <Phrases text={useCases.title} />
          </h2>
          <p className="text-[17px] text-[var(--cw-fg-soft)]">{useCases.lead}</p>
        </div>
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,300px),1fr))] gap-5">
          {useCases.items.map((item) => (
            <article key={item.title} className="flex min-w-0 flex-col gap-4 rounded-[14px] border border-[var(--cw-line)] p-6">
              <h3 className="text-[19px] font-bold">
                <Phrases text={item.title} />
              </h3>
              <p className="lp-solid max-w-[90%] self-end rounded-[12px_12px_2px_12px] px-3.5 py-2.5 text-sm">{item.prompt}</p>
              <div className="rounded-[10px] bg-[var(--cw-bg-soft)] px-3.5 py-3 text-[13px] [overflow-wrap:anywhere]">
                <p className="lp-link-color font-mono text-xs">{item.resultPath}</p>
                <p>{item.resultNote}</p>
              </div>
              <p className="text-sm text-[var(--cw-fg-soft)]">{item.outcome}</p>
            </article>
          ))}
        </div>
      </div>
    </section>
  );
}
