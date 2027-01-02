import { decodeFeedCursor, encodeFeedCursor, FeedCursorDecodeError, positionOfPageRow } from './feed-cursor';

const ID = '0123456789abcdef01234567';
const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64url');

describe('feed cursor', () => {
  it('round-trips a dated and an undated position without padding', () => {
    for (const updatedAt of [new Date('2026-05-01T12:34:56.789Z'), new Date(0), new Date(-1), new Date('1931-04-05T06:07:08.009Z'), null]) {
      const cursor = encodeFeedCursor({ updatedAt, id: ID });
      expect(cursor).not.toContain('=');
      expect(decodeFeedCursor(cursor)).toEqual({ updatedAt, id: ID });
    }
    expect(Buffer.from(encodeFeedCursor({ updatedAt: null, id: ID }), 'base64url').toString()).toBe(`f1|u|${ID}`);
  });

  it.each([
    ['another prefix', b64(`f2|1|${ID}`)],
    ['upper case hex', b64(`f1|1|${ID.toUpperCase()}`)],
    ['a short id', b64('f1|1|0123')],
    ['a leading zero', b64(`f1|01|${ID}`)],
    ['a negative zero', b64(`f1|-0|${ID}`)],
    ['a negative time with a leading zero', b64(`f1|-01|${ID}`)],
    ['a time out of range', b64(`f1|9999999999999999|${ID}`)],
    ['trailing data', b64(`f1|1|${ID}|x`)],
    ['padding', `${b64(`f1|1|${ID}`)}=`],
    ['a non-base64url character', `${b64(`f1|1|${ID}`)}+`],
    ['an empty string', ''],
  ])('rejects %s', (_label, cursor) => {
    expect(() => decodeFeedCursor(cursor)).toThrow(FeedCursorDecodeError);
  });

  it('rejects a non-canonical encoding of a valid payload', () => {
    // 'f1|1|<id>' is 29 bytes, so the last base64 char carries unused bits.
    const canonical = b64(`f1|1|${ID}`);
    const last = canonical.at(-1) as string;
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const alternative = `${canonical.slice(0, -1)}${alphabet[alphabet.indexOf(last) + 1]}`;
    expect(Buffer.from(alternative, 'base64url').toString()).toBe(`f1|1|${ID}`);
    expect(() => decodeFeedCursor(alternative)).toThrow(FeedCursorDecodeError);
  });

  it('dates a row only when its updatedAt is a Date', () => {
    const when = new Date('2026-01-01T00:00:00Z');
    expect(positionOfPageRow({ id: ID, updatedAt: when })).toEqual({ updatedAt: when, id: ID });
    for (const updatedAt of [null, undefined, '2026-01-01T00:00:00Z']) {
      expect(positionOfPageRow({ id: ID, updatedAt })).toEqual({ updatedAt: null, id: ID });
    }
  });
});
