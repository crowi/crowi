'use client';

import { QRCodeSVG } from 'qrcode.react';

/** Drawn as inline SVG in the browser: the value holds the secret, so no image URL and no external service. */
export function TwoFactorQrCode({ value, label }: { value: string; label: string }) {
  return (
    <div role="img" aria-label={label} className="mx-auto w-fit max-w-full">
      <QRCodeSVG value={value} size={192} level="M" marginSize={4} className="h-auto max-w-full" />
    </div>
  );
}
