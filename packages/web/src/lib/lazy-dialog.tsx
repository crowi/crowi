'use client';

import * as m from '@paraglide/messages.js';
import { type ComponentType, useEffect, useRef, useState } from 'react';
import { notify } from './notify';

interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * A dialog whose code is fetched the first time it opens, to keep it out of what the screen loads first. Once shown it
 * stays mounted. `next/dynamic` would hand a failed fetch (offline, or a tab older than the last update) to the error
 * page, and with it whatever is being written on the screen; here the dialog closes and says so.
 *
 * `preload` starts the fetch ahead, for the menu that offers the dialog to call as it opens.
 */
export function lazyDialog<P extends DialogProps>(load: () => Promise<ComponentType<P>>): ComponentType<P> & { preload: () => void } {
  let loaded: ComponentType<P> | null = null;

  const fetchDialog = async () => {
    loaded ??= await load();
    return loaded;
  };

  function LazyDialog(props: P) {
    const { open, onOpenChange } = props;
    const [Dialog, setDialog] = useState<ComponentType<P> | null>(() => loaded);
    const close = useRef(onOpenChange);
    useEffect(() => {
      close.current = onOpenChange;
    });

    useEffect(() => {
      if (!open || Dialog) return;
      let gone = false;
      fetchDialog().then(
        (component) => {
          if (!gone) setDialog(() => component);
        },
        () => {
          if (gone) return;
          notify.error(m['common.dialog_load_failed']());
          close.current(false);
        },
      );
      return () => {
        gone = true;
      };
    }, [open, Dialog]);

    return Dialog ? <Dialog {...props} /> : null;
  }

  // A failure is told when the dialog is opened, which fetches again.
  return Object.assign(LazyDialog, { preload: () => void fetchDialog().catch(() => undefined) });
}
