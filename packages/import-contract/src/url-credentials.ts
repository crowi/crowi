/** The refusal of credentials written into a URL, shared by the adapters that read URLs out of source content. */

const CREDENTIAL_PARAMETERS: ReadonlySet<string> = new Set([
  'access_token',
  'refresh_token',
  'id_token',
  'token',
  'api_key',
  'apikey',
  'password',
  'auth',
  'authorization',
  'session',
  'sessionid',
  'signature',
  'sig',
  'x-amz-credential',
  'x-amz-signature',
  'x-amz-security-token',
  'x-goog-credential',
  'x-goog-signature',
]);

const asciiLower = (name: string): string => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

function hasUserinfo(address: string): boolean {
  const authority = /^(?:[A-Za-z][A-Za-z0-9+.-]*:)?[\\/]{2}([^\\/?#]*)/.exec(address)?.[1];
  if (authority?.includes('@')) return true;
  // With a base too: on a page, a browser reads a host after any run of two or more slashes.
  return [undefined, 'https://crowi.invalid/'].some((base) => {
    const url = URL.parse(address, base);
    return url !== null && (url.username !== '' || url.password !== '');
  });
}

function hasCredentialQuery(address: string, extra: ReadonlySet<string>): boolean {
  const query = /^[^?#]*\?([^#]*)/.exec(address)?.[1];
  if (query === undefined) return false;
  for (const name of new URLSearchParams(query).keys()) {
    const lower = asciiLower(name);
    if (CREDENTIAL_PARAMETERS.has(lower) || extra.has(lower)) return true;
  }
  return false;
}

/** Whether `address` carries userinfo or an authentication query parameter; `extraParameters` adds names (any case). */
export function urlCarriesCredential(address: string, extraParameters: readonly string[] = []): boolean {
  // What a browser drops before it reads a URL.
  const read = address.replace(/[\t\n\r]/g, '').replace(/^[\u0000-\u0020]+/, '');
  return hasUserinfo(read) || hasCredentialQuery(read, new Set(extraParameters.map(asciiLower)));
}

/** Anything written with `scheme://` or `//`. */
const URL_IN_TEXT = /(?:[A-Za-z][A-Za-z0-9+.-]{0,31}:)?\/\/[^\s"'<>`]+/g;
/** A further URL in one run: after prose or a separator, where it cannot be a part of the URL before it. */
const NEXT_URL = /(?<=[^\x00-\x7f]|[,;|])(?:[A-Za-z][A-Za-z0-9+.-]{0,31}:)?\/\//g;
const SCHEME = /[A-Za-z][A-Za-z0-9+.-]{0,31}:\/\//g;

/** Japanese prose runs on without a space after a URL, so the URL is also ended at its punctuation. */
const PROSE = /[\u3000-\u303f\uff00-\uff0f\uff1a-\uff20]/;
const NON_ASCII = /[^\x00-\x7f]/;

const cutAt = (pattern: RegExp, text: string): string => {
  const at = text.search(pattern);
  return at < 0 ? text : text.slice(0, at);
};

/**
 * Where `text` holds URLs that carry credentials, in order. A URL ends before the prose that follows it without a space,
 * as long as what is left still shows the credential.
 */
export function credentialUrlRanges(text: string, extraParameters: readonly string[] = []): { from: number; to: number }[] {
  const ranges: { from: number; to: number }[] = [];
  const carries = (address: string): boolean => urlCarriesCredential(address, extraParameters);
  for (const { 0: run, index } of text.matchAll(URL_IN_TEXT)) {
    const starts = [0, ...[...run.matchAll(NEXT_URL)].map((match) => match.index)];
    starts.forEach((start, position) => {
      const one = run.slice(start, starts[position + 1]);
      // Two URLs with nothing in between are read as the first one, whose query hides that of the second.
      const at = carries(one) ? 0 : [...one.matchAll(SCHEME)].map((match) => match.index).find((inner) => inner > 0 && carries(one.slice(inner)));
      if (at === undefined) return;
      const url = one.slice(at);
      const written = cutAt(PROSE, url);
      const ascii = cutAt(NON_ASCII, written);
      const length = carries(ascii) && !ascii.endsWith('=') ? ascii.length : carries(written) ? written.length : url.length;
      ranges.push({ from: index + start + at, to: index + start + at + length });
    });
  }
  return ranges;
}
