import { format } from 'node:util';
import Debug from 'debug';

/** Turns every `crowi:*` debug namespace on and collects what they write, until `restore` puts both back. */
export function captureDebug(): { logged: string[]; restore: () => void } {
  const logged: string[] = [];
  const previousNamespaces = Debug.disable();
  const previousLog = Debug.log;
  Debug.log = (...args: unknown[]) => void logged.push(format(...args));
  Debug.enable('crowi:*');
  return {
    logged,
    restore: () => {
      Debug.log = previousLog;
      Debug.disable();
      Debug.enable(previousNamespaces);
    },
  };
}
