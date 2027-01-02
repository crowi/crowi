'use client';

import type { AttachmentMediaKind } from '@crowi/api-contract';
import { type ReactNode, useState } from 'react';

interface AttachmentMediaPlayerProps {
  kind: AttachmentMediaKind;
  src: string;
  name: string;
  className?: string;
  /** Shown instead of the player when the browser cannot play the file. */
  fallback: ReactNode;
}

/** Native video / audio player for an attachment. Key it by attachment so a different one starts fresh. */
export function AttachmentMediaPlayer({ kind, src, name, className, fallback }: AttachmentMediaPlayerProps) {
  const [failed, setFailed] = useState(false);
  if (failed) return fallback;
  if (kind === 'video') {
    return <video src={src} controls preload="metadata" playsInline aria-label={name} onError={() => setFailed(true)} className={className} />;
  }
  return <audio src={src} controls preload="metadata" aria-label={name} onError={() => setFailed(true)} className={className} />;
}
