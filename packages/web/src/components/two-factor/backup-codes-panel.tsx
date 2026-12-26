'use client';

import * as m from '@paraglide/messages.js';
import { useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';

export interface BackupCodesPanelProps {
  codes: string[];
  acknowledging?: boolean;
  onAcknowledge?: () => void | Promise<void>;
  onClose?: () => void;
}

/** The only time a set of backup codes can be seen: the server keeps hashes. */
export function BackupCodesPanel({ codes, acknowledging = false, onAcknowledge, onClose }: BackupCodesPanelProps) {
  const [copied, setCopied] = useState(false);
  const text = codes.join('\n');

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      // No clipboard access: the codes stay selectable on screen.
      setCopied(false);
    }
  };

  const download = () => {
    const url = URL.createObjectURL(new Blob([`${text}\n`], { type: 'text/plain' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'crowi-backup-codes.txt';
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="min-w-0 space-y-4">
      <p className="text-muted-foreground text-sm">{m['me.two_factor.codes_lead']()}</p>
      <ul data-print-area aria-label={m['me.two_factor.codes_heading']()} className="bg-muted space-y-1 rounded-md p-3 font-mono text-sm break-all">
        {codes.map((code) => (
          <li key={code}>{code}</li>
        ))}
      </ul>

      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" size="sm" onClick={copy}>
          {copied ? m['me.two_factor.codes_copy_done']() : m['me.two_factor.codes_copy']()}
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={download}>
          {m['me.two_factor.codes_download']()}
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={() => window.print()}>
          {m['me.two_factor.codes_print']()}
        </Button>
      </div>

      <Alert>
        <AlertDescription>
          <p>{m['me.two_factor.codes_not_saved']()}</p>
          {onClose && <p>{m['me.two_factor.codes_close_warning']()}</p>}
        </AlertDescription>
      </Alert>

      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        {onClose && (
          <Button type="button" variant="ghost" onClick={onClose}>
            {m['me.two_factor.codes_close']()}
          </Button>
        )}
        {onAcknowledge && (
          <Button type="button" onClick={() => void onAcknowledge()} disabled={acknowledging}>
            {m['me.two_factor.codes_acknowledge']()}
          </Button>
        )}
      </div>
    </div>
  );
}
