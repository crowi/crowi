import type { Dictionary } from '@/lib/dictionaries';
import { Phrases } from './phrases';

type Example = Dictionary['whyMarkdown']['example'];

/** Both panes come from the same sections, so the rendered page and its source cannot drift apart. */
function toMarkdown(sections: Example['sections']) {
  return sections
    .map(({ heading, kind, items }) => [`## ${heading}`, '', ...items.map((item) => `${kind === 'tasks' ? '- [ ]' : '-'} ${item}`)].join('\n'))
    .join('\n\n');
}

function InlineMarkdown({ text }: { text: string }) {
  const [before, bold, after] = text.split('**');
  if (bold === undefined) return text;
  return (
    <>
      {before}
      <strong>{bold}</strong>
      {after}
    </>
  );
}

const PANE_LABEL = 'text-[13px] font-semibold text-[var(--cw-muted)]';

function MarkdownExample({ example }: { example: Example }) {
  return (
    <div className="flex flex-col gap-5">
      <h3 className="text-[22px] font-bold text-balance">
        <Phrases text={example.title} />
      </h3>
      <div className="overflow-clip rounded-[14px] border border-[var(--cw-line-strong)] bg-[var(--cw-bg)]">
        <p className="border-b border-[var(--cw-line)] bg-[var(--cw-bg-band)] px-5 py-3 font-mono text-xs text-[var(--cw-muted)] [overflow-wrap:anywhere]">
          {example.path}
        </p>
        <div className="grid min-[761px]:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-4 p-5 min-[761px]:p-7">
            <p className={PANE_LABEL}>{example.browserLabel}</p>
            {example.sections.map(({ heading, kind, items }) => (
              <div key={heading} className="flex flex-col gap-2">
                {/* Not a heading element: it belongs to the example page, not to this page's outline. */}
                <p className="text-xl font-bold">{heading}</p>
                <ul className={`flex flex-col gap-1.5 text-[15px] ${kind === 'tasks' ? '' : 'list-disc pl-5'}`}>
                  {items.map((item) => (
                    <li key={item} className={kind === 'tasks' ? 'flex gap-2.5' : undefined}>
                      {kind === 'tasks' && <span aria-hidden className="mt-[5px] size-4 shrink-0 rounded-[3px] border border-[var(--cw-muted)]" />}
                      <span>
                        <InlineMarkdown text={item} />
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
          <div className="flex min-w-0 flex-col gap-4 border-[var(--cw-line)] bg-[var(--cw-bg-soft)] p-5 max-[760px]:border-t min-[761px]:border-l min-[761px]:p-7">
            <p className={PANE_LABEL}>{example.sourceLabel}</p>
            <pre className="font-mono text-[13px] leading-[1.9] whitespace-pre-wrap [overflow-wrap:anywhere]">
              <code>{toMarkdown(example.sections)}</code>
            </pre>
          </div>
        </div>
      </div>
    </div>
  );
}

export function WhyMarkdown({ whyMarkdown }: { whyMarkdown: Dictionary['whyMarkdown'] }) {
  return (
    <section id="markdown" className="scroll-mt-14 border-b border-[var(--cw-line)] bg-[var(--cw-bg-soft)] py-20 min-[761px]:py-28">
      <div className="lp-wrap flex flex-col gap-12">
        <div className="max-w-[720px]">
          <p className="lp-eyebrow">{whyMarkdown.eyebrow}</p>
          <h2 className="lp-h2 mt-3 mb-4">
            <Phrases text={whyMarkdown.title} />
          </h2>
          <div className="flex flex-col gap-3 text-[17px] text-[var(--cw-fg-soft)]">
            {whyMarkdown.body.map((paragraph) => (
              <p key={paragraph}>{paragraph}</p>
            ))}
          </div>
        </div>
        <MarkdownExample example={whyMarkdown.example} />
        <ul className="grid gap-x-10 gap-y-6 min-[761px]:grid-cols-3">
          {whyMarkdown.points.map((point) => (
            <li key={point.title}>
              <h3 className="text-[17px] font-bold">
                <Phrases text={point.title} />
              </h3>
              <p className="text-[15px] text-[var(--cw-fg-soft)]">{point.body}</p>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
