import type { Dictionary } from '@/lib/dictionaries';

const BADGE_CLASS: Record<string, string> = {
  released: 'bg-[var(--cw-ember-strong)] text-[var(--cw-on-ember)]',
  next: 'lp-link-color bg-[var(--cw-bg-band)]',
  planned: 'bg-[var(--cw-bg-band)] text-[var(--cw-muted)]',
};

export function Roadmap({ roadmap, releaseVersion }: { roadmap: Dictionary['roadmap']; releaseVersion: string }) {
  return (
    <section id="roadmap" className="scroll-mt-14 bg-[var(--cw-bg-band)] py-20 min-[761px]:py-28">
      <div className="lp-wrap flex flex-col gap-12">
        <div className="flex flex-wrap items-end justify-between gap-6">
          <div>
            <p className="lp-eyebrow">{roadmap.eyebrow}</p>
            <h2 className="lp-h2 mt-3 mb-3 text-balance">{roadmap.title}</h2>
            <p className="max-w-[640px] text-[17px] text-[var(--cw-fg-soft)]">{roadmap.lead}</p>
          </div>
          <a href="#roadmap" className="lp-link font-semibold">
            {roadmap.detail}
          </a>
        </div>
        <ol className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,220px),1fr))] gap-4">
          {roadmap.items.map((item, index) => {
            const released = item.status === 'released';
            return (
              <li
                key={item.version}
                className={`flex min-w-0 flex-col gap-2.5 rounded-[14px] p-6 ${released ? 'lp-solid' : 'border border-[var(--cw-line)] bg-[var(--cw-bg)]'}`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[28px] font-bold">{index === 0 ? releaseVersion : item.version}</span>
                  <span className={`rounded-full px-2.5 py-0.5 text-xs ${BADGE_CLASS[item.status]}`}>{item.statusLabel}</span>
                </div>
                <h3 className="font-semibold">{item.title}</h3>
                <p className={`text-sm ${released ? 'lp-on-solid-soft' : 'text-[var(--cw-muted)]'}`}>{item.body}</p>
              </li>
            );
          })}
        </ol>
      </div>
    </section>
  );
}
