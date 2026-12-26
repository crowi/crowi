// Static checks of the crowi.wiki landing page: its two dictionaries, links and images. CI runs these with no install
// step, so only the node standard library is used.
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { collectDocsFiles } from './check-docs-links.mjs'
import { customers } from '../apps/crowi-site/src/lib/lp-customers.mjs'
import { splitPhrases } from '../apps/crowi-site/src/lib/phrases.mjs'
import { firstSentence, summarize, toCards } from '../apps/crowi-site/src/lib/release-notes.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SITE = join(ROOT, 'apps', 'crowi-site')
const LOCALES = ['ja', 'en']

const readJson = (...parts) => JSON.parse(readFileSync(join(SITE, ...parts), 'utf8'))
const dictionaries = Object.fromEntries(LOCALES.map((locale) => [locale, readJson('src', 'dictionaries', `${locale}.json`)]))
const lpLinks = readJson('src', 'lib', 'lp-links.json')

/** The key structure and array lengths of a JSON value, with every leaf reduced to its type. */
function collectKeyShape(value) {
  if (Array.isArray(value)) return value.map(collectKeyShape)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, collectKeyShape(value[key])]),
    )
  }
  return typeof value
}

const SOURCE_BANNED = ['alpha', 'Coming Soon', '開発再起動', 'Active development', 'Reignite', 'Zenn']
const DICTIONARY_BANNED = [...SOURCE_BANNED, 'Slack への通知', 'Slack notification']

/** Case-insensitive search. `encode` turns a word into the form the haystack was read in. */
function findBanned(text, words, encode = (word) => word) {
  const haystack = text.toLowerCase()
  return words.filter((word) => haystack.includes(encode(word).toLowerCase()))
}

// Files are read byte for byte so that images are scanned too; a non-ASCII word has to be encoded the same way.
const asLatin1 = (word) => Buffer.from(word, 'utf8').toString('latin1')

/** The relative path is part of the scanned text, so a banned word in a file name is caught as well. */
function findBannedInFile(path, bytes) {
  return findBanned(`${asLatin1(path)}\n${bytes.toString('latin1')}`, SOURCE_BANNED, asLatin1)
}

const ROADMAP_VERSIONS = ['2.0', '2.1', '2.2', '2.3', '2.4', '2.5']
const ROADMAP_STATUSES = ['released', 'next', 'planned']
const ROADMAP_INTERNAL = ['RFC', 'feature-', 'dev-2', '2.6']

function checkRoadmap(roadmap) {
  assert.deepEqual(
    roadmap.items.map((item) => item.version),
    ROADMAP_VERSIONS,
  )
  for (const item of roadmap.items) assert.ok(ROADMAP_STATUSES.includes(item.status), `unknown roadmap status: ${item.status}`)
  assert.deepEqual(findBanned(JSON.stringify(roadmap), ROADMAP_INTERNAL), [], 'the roadmap names something internal')
}

const SECTION_IDS = ['top', 'markdown', 'usecases', 'ai', 'start', 'plugins', 'features', 'releases', 'roadmap', 'customers', 'github']

function walk(value, visit, key) {
  visit(value, key)
  if (value !== null && typeof value === 'object') {
    for (const [childKey, child] of Object.entries(value)) walk(child, visit, childKey)
  }
}

const missingDocsPages = (slugs, pages) =>
  slugs.flatMap((slug) => LOCALES.map((locale) => `${locale}/${slug}.mdx`).filter((page) => !pages.has(page)))

/** Every link of the dictionary goes through lp-links.json or a section id; a dictionary never holds a URL. */
function checkDictionaryLinks(dictionary, links) {
  for (const link of dictionary.footer.groups.flatMap((group) => group.links)) {
    const kinds = ['docs', 'external', 'anchor'].filter((kind) => Object.hasOwn(link, kind))
    assert.equal(kinds.length, 1, `a footer link needs exactly one of docs / external / anchor: ${link.label}`)
    const [kind] = kinds
    if (kind === 'anchor') assert.ok(SECTION_IDS.includes(link.anchor), `unknown section id: ${link.anchor}`)
    else assert.ok(Object.hasOwn(links[kind], link[kind]), `unknown ${kind} key: ${link[kind]}`)
  }
  walk(dictionary, (value, key) => {
    assert.notEqual(key, 'href', 'a dictionary must not hold an href')
    if (typeof value === 'string') assert.doesNotMatch(value, /^https?:\/\//, 'a dictionary must not hold a URL')
  })
}

const isWebp = (bytes) => bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP'
const IMAGE_LIMITS_KB = { hero: 300, 'shared-page': 150 }

function checkImage(name, bytes, limitKb) {
  assert.ok(isWebp(bytes), `${name} is not a webp file`)
  assert.ok(bytes.length <= limitKb * 1024, `${name} is larger than ${limitKb} KB`)
}

test('the ja and en dictionaries have the same shape', () => {
  assert.deepEqual(collectKeyShape(dictionaries.en), collectKeyShape(dictionaries.ja))
})

test('a missing key or a shorter array changes the shape', () => {
  const full = { a: { b: 'x', c: 'y' }, d: [1, 2] }
  assert.notDeepEqual(collectKeyShape({ a: { b: 'x' }, d: [1, 2] }), collectKeyShape(full))
  assert.notDeepEqual(collectKeyShape({ ...full, d: [1] }), collectKeyShape(full))
})

test('the dictionaries carry no pre-release or retired wording', () => {
  for (const locale of LOCALES) assert.deepEqual(findBanned(JSON.stringify(dictionaries[locale]), DICTIONARY_BANNED), [], locale)
})

test('no file under src/ or public/ carries pre-release wording', () => {
  for (const directory of ['src', 'public']) {
    for (const entry of readdirSync(join(SITE, directory), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue
      const file = join(entry.parentPath, entry.name)
      const path = relative(SITE, file)
      assert.deepEqual(findBannedInFile(path, readFileSync(file)), [], path)
    }
  }
})

test('banned wording is found in dictionaries, in file bytes and in file names', () => {
  assert.deepEqual(findBanned('Slack への通知にも対応', DICTIONARY_BANNED), ['Slack への通知'])
  assert.deepEqual(findBannedInFile('src/a.ts', Buffer.from('coming SOON / 開発再起動', 'utf8')), ['Coming Soon', '開発再起動'])
  assert.deepEqual(findBannedInFile('public/crowi-reignite.webp', Buffer.from('x')), ['Reignite'])
})

test('the roadmap lists 2.0 to 2.5 with public wording', () => {
  for (const locale of LOCALES) checkRoadmap(dictionaries[locale].roadmap)
})

test('a wrong order, status or internal word fails the roadmap check', () => {
  const { items } = dictionaries.ja.roadmap
  assert.throws(() => checkRoadmap({ items: [...items].reverse() }))
  assert.throws(() => checkRoadmap({ items: items.map((item) => ({ ...item, status: 'done' })) }))
  assert.throws(() => checkRoadmap({ lead: 'dev-2.1', items }))
})

test('the Markdown example is the page shown in the hero screenshot', () => {
  for (const locale of LOCALES) {
    const { hero, whyMarkdown } = dictionaries[locale]
    assert.ok(hero.frameUrl.endsWith(whyMarkdown.example.path), locale)
  }
})

test('the alt text of the social card is the hero title the card shows', () => {
  const source = readFileSync(join(SITE, 'src', 'lib', 'social-metadata.ts'), 'utf8')
  for (const [locale, separator] of [['ja', ''], ['en', ' ']]) {
    assert.ok(source.includes(`Crowi — ${dictionaries[locale].hero.title.join(separator)}`), locale)
  }
})

test('Japanese display text breaks between phrases, never inside a word or before a particle', () => {
  const phrases = (text) => splitPhrases(text).join('|').replaceAll('\u00a0', '_')
  assert.equal(phrases('表現は豊かに。ソースはシンプルに。'), '表現は|豊かに。|ソースは|シンプルに。')
  assert.equal(phrases('人間と AI の共通言語。'), '人間と AI_の|共通言語。')
  assert.equal(phrases('いま、もっと意味を持つ。'), 'いま、|もっと|意味を|持つ。')
  assert.equal(phrases('同じページを、人も AI も読み書きする。'), '同じ|ページを、|人も AI_も|読み書きする。')
  assert.equal(phrases('プラグインでつなぐ。'), 'プラグインでつなぐ。')
  assert.equal(phrases('2014 年に選んだ Markdown が、'), '2014_年に|選んだ Markdown_が、')
  assert.equal(phrases('Rich in expression. Simple at the source.'), 'Rich in expression. Simple at the source.')
})

const docsRoot = join(SITE, 'content', 'docs')
const docsPages = new Set(collectDocsFiles(ROOT).map((file) => relative(docsRoot, file)))

test('every docs slug of lp-links.json exists in both locales', () => {
  assert.deepEqual(missingDocsPages(Object.values(lpLinks.docs), docsPages), [])
})

test('every dictionary link resolves', () => {
  for (const locale of LOCALES) checkDictionaryLinks(dictionaries[locale], lpLinks)
})

test('an unknown slug, key or section, or a URL in a dictionary, fails', () => {
  assert.deepEqual(missingDocsPages(['guide/nothing'], docsPages), ['ja/guide/nothing.mdx', 'en/guide/nothing.mdx'])
  const withLink = (link) => ({ footer: { groups: [{ links: [{ label: 'x', ...link }] }] } })
  assert.throws(() => checkDictionaryLinks(withLink({ docs: 'nothing' }), lpLinks))
  assert.throws(() => checkDictionaryLinks(withLink({ external: 'nothing' }), lpLinks))
  assert.throws(() => checkDictionaryLinks(withLink({ anchor: 'docs' }), lpLinks))
  assert.throws(() => checkDictionaryLinks(withLink({ anchor: 'ai', href: '/x' }), lpLinks))
  assert.throws(() => checkDictionaryLinks(withLink({}), lpLinks))
  assert.throws(() => checkDictionaryLinks({ ...withLink({ anchor: 'ai' }), cta: 'https://example.com' }, lpLinks))
})

test('the four screenshots are webp files within their size limits', () => {
  for (const [prefix, limitKb] of Object.entries(IMAGE_LIMITS_KB)) {
    for (const locale of LOCALES) {
      const file = join(SITE, 'public', 'lp', `${prefix}-${locale}.webp`)
      checkImage(`${prefix}-${locale}.webp`, readFileSync(file), limitKb)
    }
  }
})

test('a wrong format or an oversized image fails', () => {
  const webp = Buffer.from('RIFF0000WEBP')
  assert.throws(() => checkImage('a', Buffer.from('\x89PNG\r\n\x1a\n0000'), 1))
  assert.throws(() => checkImage('a', Buffer.concat([webp, Buffer.alloc(1024)]), 1))
})

const release = (tag, publishedAt, body = '', extra = {}) => ({
  tag_name: tag,
  html_url: `https://github.com/crowi/crowi/releases/tag/${tag}`,
  published_at: publishedAt,
  draft: false,
  prerelease: true,
  body,
  ...extra,
})

test('the recent releases are the newest distribution releases, newest first', () => {
  const cards = toCards([
    release('@crowi/plugin-slack@0.1.0', '2026-12-09T00:00:00Z'),
    release('v2.0.0-alpha.30', '2026-11-30T00:00:00Z'),
    release('v2.0.0-alpha.32', '2026-12-07T00:00:00Z'),
    release('v2.0.0-alpha.31', '2026-12-05T00:00:00Z'),
    release('v2.0.0-alpha.29', '2026-11-20T00:00:00Z'),
    release('v2.0.0-alpha.33', '2026-12-08T00:00:00Z', '', { draft: true }),
  ])
  assert.deepEqual(
    cards.map((card) => [card.version, card.date]),
    [
      ['2.0.0-alpha.32', '2026-12-07'],
      ['2.0.0-alpha.31', '2026-12-05'],
      ['2.0.0-alpha.30', '2026-11-30'],
    ],
  )
})

test('a release is summarised by its security notice, else by its first feature entry', () => {
  const security = '# v\n## Security\nThis release fixes **CVE-2026-1**: incorrect authorization. More text.\n- Affected: x\n### Minor Changes\n- abc1234: Other.'
  assert.equal(summarize(security), 'This release fixes CVE-2026-1: incorrect authorization.')
  const feature = '## Crowi core\n### `@crowi/api` 1\n### Patch Changes\n- aaaaaaa: Fix.\n### Minor Changes\n- 7694ae3: MCP clients can now attach files (RFC-0022) to a page. Also raises a limit.'
  assert.equal(summarize(feature), 'MCP clients can now attach files to a page.')
  assert.equal(summarize('### Patch Changes\n- aaaaaaa: Fix.'), null)
  assert.equal(summarize(null), null)
})

test('a summary is one sentence, without internal references, of a length a card can hold', () => {
  assert.equal(firstSentence('Pages now have permissions (RFC-0026). Second.'), 'Pages now have permissions.')
  assert.equal(firstSentence(`MCP clients can now attach files: crowi_begin_upload issues a URL${' that is long'.repeat(20)}.`), 'MCP clients can now attach files.')
  const long = firstSentence(`${'word '.repeat(80)}end.`)
  assert.ok(long.length <= 201 && long.endsWith('…'))
})

const CUSTOMERS_DIR = join(SITE, 'public', 'lp', 'customers')
const CUSTOMER_LOGO_FILE = /^[a-z0-9-]+\.(svg|png|webp)$/
const CUSTOMER_LOGO_LIMIT_KB = 100

/** Every field of every entry of lp-customers.mjs is usable, and each logo it names is a file of a reasonable size. */
function checkCustomers(entries, logoSize) {
  for (const entry of entries) {
    for (const locale of LOCALES) assert.ok(entry.name?.[locale]?.trim(), `a customer needs a ${locale} name`)
    const label = entry.name.en
    for (const file of [entry.logo, entry.logoDark].filter((file) => file !== undefined)) {
      assert.match(file, CUSTOMER_LOGO_FILE, `${label}: a logo is a lowercase svg, png or webp file name`)
      const size = logoSize(file)
      assert.notEqual(size, null, `${label}: ${file} is not under public/lp/customers/`)
      assert.ok(size <= CUSTOMER_LOGO_LIMIT_KB * 1024, `${label}: ${file} is larger than ${CUSTOMER_LOGO_LIMIT_KB} KB`)
    }
    if (entry.url !== undefined) assert.match(entry.url, /^https:\/\/[^\s]+$/, `${label}: the url is not https`)
    for (const side of ['width', 'height']) assert.ok(Number.isInteger(entry[side]) && entry[side] > 0, `${label}: ${side} is not a pixel size`)
  }
  const logos = entries.map((entry) => entry.logo)
  assert.equal(new Set(logos).size, logos.length, 'two customers share a logo')
}

const customerLogoSize = (file) => {
  const path = join(CUSTOMERS_DIR, file)
  return existsSync(path) ? statSync(path).size : null
}

test('every customer entry is complete and its logos, light and dark, exist', () => {
  checkCustomers(customers, customerLogoSize)
})

test('a missing name, logo file, bad url or size fails the customer check', () => {
  const entry = { name: { ja: 'サンプル', en: 'Sample' }, logo: 'sample.svg', url: 'https://example.com', width: 400, height: 80 }
  const sizes = { 'sample.svg': 1024, 'sample-dark.svg': 1024 }
  const size = (file) => sizes[file] ?? null
  checkCustomers([entry, { ...entry, logo: 'sample-dark.svg' }], size)
  assert.throws(() => checkCustomers([{ ...entry, name: { ja: 'サンプル' } }], size))
  assert.throws(() => checkCustomers([{ ...entry, logo: 'missing.svg' }], size))
  assert.throws(() => checkCustomers([{ ...entry, logoDark: 'missing.svg' }], size))
  assert.throws(() => checkCustomers([{ ...entry, logo: 'Sample.SVG' }], size))
  assert.throws(() => checkCustomers([{ ...entry, url: 'http://example.com' }], size))
  assert.throws(() => checkCustomers([{ ...entry, height: 0 }], size))
  assert.throws(() => checkCustomers([entry, entry], size))
  assert.throws(() => checkCustomers([entry], () => (CUSTOMER_LOGO_LIMIT_KB + 1) * 1024))
})

test('the customers section is on the page with its anchor, in both languages', () => {
  const page = readFileSync(join(SITE, 'src', 'app', '[lang]', '(home)', 'page.tsx'), 'utf8')
  assert.match(page, /<Customers lang=\{lang\} customers=\{dict\.customers\} \/>/)
  const component = readFileSync(join(SITE, 'src', 'components', 'lp', 'customers.tsx'), 'utf8')
  assert.match(component, /<section id="customers"/)
  for (const locale of LOCALES) {
    for (const key of ['title', 'inviteLead', 'cta']) assert.ok(dictionaries[locale].customers[key].trim(), `${locale}: customers.${key}`)
  }
})

test('the invitation links to the logo request form, and that form exists', () => {
  const component = readFileSync(join(SITE, 'src', 'components', 'lp', 'customers.tsx'), 'utf8')
  assert.match(component, /href=\{lpLinks\.external\.customerLogo\}/)
  const url = new URL(lpLinks.external.customerLogo)
  assert.equal(`${url.origin}${url.pathname}`, `${lpLinks.external.github}/issues/new`)
  const template = url.searchParams.get('template')
  assert.equal(template, 'customer-logo.yml')
  assert.ok(existsSync(join(ROOT, '.github', 'ISSUE_TEMPLATE', template)), `.github/ISSUE_TEMPLATE/${template} is missing`)
})
