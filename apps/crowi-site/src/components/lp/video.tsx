import type { Dictionary } from '@/lib/dictionaries';
import type { Locale } from '@/lib/i18n';
import { Phrases } from './phrases';
import { VideoPlayer } from './video-player';

export function Video({ lang, video }: { lang: Locale; video: Dictionary['video'] }) {
  return (
    <section id="video" className="scroll-mt-14 border-b border-[var(--cw-line)] py-20 min-[761px]:py-28">
      <div className="lp-wrap flex flex-col items-center gap-10">
        <div className="max-w-[680px] text-center">
          <h2 className="lp-h2 mb-4">
            <Phrases text={video.title} />
          </h2>
          <p className="text-[17px] text-[var(--cw-fg-soft)]">{video.body}</p>
        </div>
        <div className="w-full max-w-[960px]">
          <VideoPlayer lang={lang} title={video.frameTitle} playLabel={video.playLabel} />
        </div>
      </div>
    </section>
  );
}
