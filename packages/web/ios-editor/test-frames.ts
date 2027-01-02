/** Hocuspocus frames for the tests: routing key, message type and the fields after it. */
const KEY = [...new TextEncoder().encode('page\0session')];

function varUint(value: number): number[] {
  const bytes: number[] = [];
  let rest = value;
  do {
    bytes.push((rest % 0x80) | (rest >= 0x80 ? 0x80 : 0));
    rest = Math.floor(rest / 0x80);
  } while (rest > 0);
  return bytes;
}

export function frame(...parts: (number | Uint8Array)[]): Uint8Array {
  const body = parts.flatMap((part) => (typeof part === 'number' ? varUint(part) : [...varUint(part.length), ...part]));
  return new Uint8Array([...varUint(KEY.length), ...KEY, ...body]);
}

export const SYNC = 0;
export const SYNC_STEP1 = 0;
export const SYNC_STEP2 = 1;
export const SYNC_UPDATE = 2;
export const SYNC_STATUS = 8;

export const syncStatus = (applied: boolean): ArrayBuffer => frame(SYNC_STATUS, applied ? 1 : 0).buffer as ArrayBuffer;
