// Social cards on crowi.wiki: the committed card images, and the Open Graph / Twitter tags in the exported HTML.
// CI runs these with no install step and does not build the site, so the HTML checks run only when
// apps/crowi-site/out exists (after `pnpm --filter @crowi/site build`); the image checks always run.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SITE = join(ROOT, 'apps', 'crowi-site')
const OUT = join(SITE, 'out')
const ORIGIN = 'https://crowi.wiki'
const LOCALES = ['ja', 'en']

/** Width and height from a PNG's IHDR chunk. */
function pngSize(bytes) {
  assert.equal(bytes.subarray(1, 4).toString('latin1'), 'PNG', 'not a PNG file')
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
}

/** The content of each <meta> tag in the page, keyed by its property or name. */
function metaTags(html) {
  const tags = {}
  for (const [tag] of html.matchAll(/<meta\s[^>]*>/g)) {
    const key = tag.match(/(?:property|name)="([^"]+)"/)?.[1]
    const content = tag.match(/content="([^"]*)"/)?.[1]
    if (key && content !== undefined && !(key in tags)) tags[key] = content
  }
  return tags
}

for (const lang of LOCALES) {
  test(`the ${lang} card image is a 1200x630 PNG`, () => {
    const file = join(SITE, 'public', 'og', `${lang}.png`)
    assert.ok(existsSync(file), `${file} is missing; run pnpm --filter @crowi/site og:generate`)
    assert.deepEqual(pngSize(readFileSync(file)), { width: 1200, height: 630 })
  })
}

const PAGES = [
  { file: 'ja.html', lang: 'ja', url: `${ORIGIN}/ja`, type: 'website' },
  { file: 'en.html', lang: 'en', url: `${ORIGIN}/en`, type: 'website' },
  { file: join('ja', 'docs', 'guide', 'quickstart.html'), lang: 'ja', url: `${ORIGIN}/ja/docs/guide/quickstart`, type: 'article' },
]

for (const page of PAGES) {
  test(`${page.file} carries the social card tags`, { skip: !existsSync(OUT) && 'the site is not built (apps/crowi-site/out is missing)' }, () => {
    const html = readFileSync(join(OUT, page.file), 'utf8')
    const meta = metaTags(html)
    const image = `${ORIGIN}/og/${page.lang}.png`
    assert.equal(meta['og:image'], image)
    assert.equal(meta['og:image:width'], '1200')
    assert.equal(meta['og:image:height'], '630')
    assert.equal(meta['twitter:image'], image)
    assert.equal(meta['twitter:card'], 'summary_large_image')
    assert.equal(meta['og:url'], page.url)
    assert.equal(meta['og:type'], page.type)
    assert.equal(meta['og:site_name'], 'Crowi')
    assert.equal(meta['og:locale'], page.lang === 'ja' ? 'ja_JP' : 'en_US')
    const title = html.match(/<title>([^<]*)<\/title>/)?.[1]
    assert.ok(meta['og:title'], 'og:title is missing')
    assert.equal(meta['og:title'], title, 'og:title differs from <title>')
    for (const locale of LOCALES) {
      assert.match(html, new RegExp(`<link rel="alternate" hrefLang="${locale}" href="${ORIGIN}/${locale}[^"]*"`), `hreflang ${locale} is missing`)
    }
  })
}
