import { ArrowRightIcon } from 'lucide-react';
import Image from 'next/image';
import type { ReactNode } from 'react';
import type { Dictionary } from '@/lib/dictionaries';
import type { Locale } from '@/lib/i18n';

export function Hero({ lang, hero, release, children }: { lang: Locale; hero: Dictionary['hero']; release: Dictionary['release']; children: ReactNode }) {
  return (
    <section id="top" className="lp-hero scroll-mt-14 pt-16 pb-16 min-[761px]:pt-24 min-[761px]:pb-18">
      <div className="lp-wrap flex flex-col items-center gap-7 text-center">
        <a
          href="#roadmap"
          className="inline-flex items-center gap-2.5 rounded-full border border-[var(--cw-line-strong)] bg-[var(--cw-bg)] py-1.5 pr-3.5 pl-1.5 text-sm"
        >
          <span className="lp-solid rounded-full px-2.5 py-0.5 text-xs font-semibold">{release.version}</span>
          {release.announce}
          <ArrowRightIcon className="size-3.5 shrink-0" aria-hidden />
        </a>
        <h1 className="text-[clamp(36px,5.4vw,66px)] leading-[1.15] font-bold tracking-[-0.025em] text-balance">
          {hero.title[0]}
          <br />
          {hero.title[1]}
        </h1>
        <p className="max-w-[680px] text-lg text-[var(--cw-fg-soft)] min-[761px]:text-[19px]">
          {hero.lead[0]}
          <br />
          {hero.lead[1]}
        </p>
        <div className="flex flex-wrap justify-center gap-3">
          <a href="#start" className="lp-solid inline-flex min-h-13 items-center rounded-[10px] px-6.5 font-semibold">
            {hero.ctaStart}
          </a>
          <a
            href="#usecases"
            className="inline-flex min-h-13 items-center rounded-[10px] border border-[var(--cw-line-strong)] bg-[var(--cw-bg)] px-6.5 font-semibold"
          >
            {hero.ctaUseCases}
          </a>
        </div>
        <p lang="en" className="text-[13px] text-[var(--cw-muted)]">
          {hero.note}
        </p>

        <figure className="mt-8 flex w-full max-w-[1080px] flex-col gap-3">
          <div className="overflow-clip rounded-[14px] border border-[var(--cw-line-strong)] bg-[var(--cw-bg)] text-left shadow-[0_40px_80px_-40px_rgb(17_26_27/0.35)]">
            <div className="flex h-10 items-center gap-2 border-b border-[var(--cw-line)] bg-[var(--cw-bg-band)] px-4">
              <span aria-hidden className="size-[11px] shrink-0 rounded-full bg-[var(--cw-line-strong)]" />
              <span aria-hidden className="size-[11px] shrink-0 rounded-full bg-[var(--cw-line-strong)]" />
              <span aria-hidden className="size-[11px] shrink-0 rounded-full bg-[var(--cw-line-strong)]" />
              <span className="ml-4 min-w-0 truncate font-mono text-xs text-[var(--cw-muted)]">{hero.frameUrl}</span>
            </div>
            <Image
              src={`/lp/hero-${lang}.webp`}
              alt={hero.screenshotAlt}
              width={2160}
              height={1146}
              loading="eager"
              fetchPriority="high"
              className="block h-auto w-full"
            />
          </div>
          <figcaption className="text-[13px] text-[var(--cw-muted)]">{hero.caption}</figcaption>
        </figure>

        {children}
      </div>
    </section>
  );
}
