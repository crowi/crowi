import type { Dictionary } from '@/lib/dictionaries';
import lpLinks from '@/lib/lp-links.json';
import { DiscordMark, GithubMark, SponsorHeart } from './brand-icons';
import { Phrases } from './phrases';

const PILL_LINK_CLASS = 'lp-on-solid-outline inline-flex min-h-11 items-center gap-2 rounded-full px-5 text-[15px] font-semibold';

export function OpenSource({ openSource }: { openSource: Dictionary['openSource'] }) {
  return (
    <section id="github" className="scroll-mt-14 py-20 min-[761px]:py-30">
      <div className="lp-wrap">
        <div className="lp-solid flex flex-col items-center gap-5.5 rounded-3xl px-6 py-14 text-center min-[761px]:px-12 min-[761px]:py-18">
          <h2 className="text-[clamp(max(1.375rem,min(1.875rem,7vw)),4vw,2.875rem)] leading-[1.25] font-bold text-balance">
            <Phrases text={openSource.title} />
          </h2>
          <p className="lp-on-solid-soft max-w-[560px] text-[17px]">{openSource.lead}</p>
          <div className="flex flex-wrap justify-center gap-3">
            <a
              href={lpLinks.external.github}
              target="_blank"
              rel="noreferrer"
              className="inline-flex min-h-13 items-center gap-2.5 rounded-[10px] bg-[var(--cw-on-solid)] px-6.5 font-semibold text-[var(--cw-solid)]"
            >
              <GithubMark className="size-4.5" />
              {openSource.ctaGithub}
            </a>
            <a href="#start" className="lp-on-solid-outline inline-flex min-h-13 items-center rounded-[10px] px-6.5 font-semibold">
              {openSource.ctaDocker}
            </a>
          </div>
          <p className="lp-on-solid-soft mt-2 max-w-[560px] text-[15px]">{openSource.sponsors}</p>
          <div className="flex flex-wrap justify-center gap-3">
            <a href={lpLinks.external.discord} target="_blank" rel="noreferrer" className={PILL_LINK_CLASS}>
              <DiscordMark className="size-4.5" />
              {openSource.ctaDiscord}
            </a>
            <a href={lpLinks.external.sponsors} target="_blank" rel="noreferrer" className={PILL_LINK_CLASS}>
              <SponsorHeart className="size-4" />
              {openSource.ctaSponsors}
            </a>
          </div>
        </div>
      </div>
    </section>
  );
}
