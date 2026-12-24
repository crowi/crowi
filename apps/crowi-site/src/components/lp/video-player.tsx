'use client';

import { PlayIcon } from 'lucide-react';
import Image from 'next/image';
import { type MouseEvent, useEffect, useRef, useState } from 'react';
import type { Locale } from '@/lib/i18n';

const VIDEO_ID = 'pLmkudla1Kc';

/** YouTube is contacted only once the visitor presses play; without JavaScript the poster is a plain link to the video. */
export function VideoPlayer({ lang, title, playLabel }: { lang: Locale; title: string; playLabel: string }) {
  const [playing, setPlaying] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    if (playing) frame.current?.focus();
  }, [playing]);

  const play = (event: MouseEvent) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    setPlaying(true);
  };

  // The narration is in English, so other readers get captions from the start.
  const params = new URLSearchParams({ autoplay: '1', rel: '0', hl: lang, ...(lang === 'en' ? {} : { cc_load_policy: '1', cc_lang_pref: lang }) });

  return (
    <div className="relative aspect-video min-h-[200px] overflow-clip rounded-[14px] border border-[var(--cw-line-strong)] bg-[var(--cw-trust-bg)] shadow-[0_40px_80px_-40px_rgb(17_26_27/0.35)]">
      {playing ? (
        <iframe
          ref={frame}
          src={`https://www.youtube-nocookie.com/embed/${VIDEO_ID}?${params}`}
          title={title}
          allow="autoplay; encrypted-media; fullscreen; picture-in-picture"
          allowFullScreen
          referrerPolicy="strict-origin-when-cross-origin"
          className="absolute inset-0 size-full"
        />
      ) : (
        <a
          href={`https://www.youtube.com/watch?v=${VIDEO_ID}`}
          onClick={play}
          aria-label={playLabel}
          className="group absolute inset-0 grid place-items-center focus-visible:outline-3 focus-visible:-outline-offset-3 focus-visible:outline-[var(--cw-trust-accent)]"
        >
          <Image src="/lp/video-poster.webp" alt="" width={1270} height={714} loading="lazy" className="absolute inset-0 size-full object-cover" />
          <span aria-hidden className="absolute inset-0 bg-black/35 transition-colors group-hover:bg-black/25" />
          <span className="relative grid size-16 place-items-center rounded-full bg-white text-[#111a1b] shadow-lg min-[761px]:size-20">
            <PlayIcon className="ml-1 size-7 fill-current min-[761px]:size-9" aria-hidden />
          </span>
        </a>
      )}
    </div>
  );
}
