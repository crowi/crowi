import { z } from '@hono/zod-openapi';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CONTROL_CHARACTER_FREE, CONTROL_CHARACTERS, hasControlCharacter, withoutControlCharacters } from './control-chars';

const CONTROLS = ['\u0000', '\t', '\n', '\r', '\u001f', '\u007f', '\u0080', '\u0085', '\u009f'];
const ALLOWED = ['', 'a', ' ', 'とくに 問題ない', '\u00a0', '~', '😀'];

describe('util/control-chars', () => {
  it('detects C0, DEL and C1 characters anywhere in a string', () => {
    for (const c of CONTROLS) {
      for (const value of [c, `${c}a`, `a${c}b`, `a${c}`]) {
        assert.equal(hasControlCharacter(value), true, JSON.stringify(value));
        assert.equal(CONTROL_CHARACTERS.test(value), true);
        assert.equal(CONTROL_CHARACTER_FREE.test(value), false);
      }
    }
  });

  it('allows printable text and the empty string', () => {
    for (const value of ALLOWED) {
      assert.equal(hasControlCharacter(value), false, JSON.stringify(value));
      assert.equal(CONTROL_CHARACTER_FREE.test(value), true);
    }
  });

  it('applies to a zod string schema, before a following trim', () => {
    const schema = withoutControlCharacters(z.string()).trim().min(1);
    assert.equal(schema.safeParse(' ok ').success, true);
    for (const value of ['\tok', 'ok\n', 'o\u0085k']) {
      assert.equal(schema.safeParse(value).success, false, JSON.stringify(value));
    }
    const result = schema.safeParse('a\u0000');
    assert.equal(result.error?.issues[0].message, 'must not contain control characters');
  });
});
