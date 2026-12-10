// The compose file served at https://crowi.wiki/compose.yaml is a copy of the one the install page prints, in both
// locales. A version bump that misses one of the three is caught here.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SITE = join(ROOT, 'apps', 'crowi-site')

const OPENING = /^ {0,3}(`{3,}|~{3,})(.*)$/

const trimTrailingNewlines = (text) => text.replace(/\n+$/, '')

/** The body of the one `yaml title="compose.yaml"` code block of an MDX source; throws unless there is exactly one. */
function extractComposeBlock(source) {
  const blocks = []
  let fence = null
  for (const line of source.split('\n')) {
    if (fence === null) {
      const opening = OPENING.exec(line)
      if (!opening) continue
      const [, marker, info] = opening
      const wanted = info.trim().split(/\s+/)[0] === 'yaml' && info.includes('title="compose.yaml"')
      fence = { marker, body: wanted ? [] : null }
    } else if (new RegExp(`^ {0,3}${fence.marker[0]}{${fence.marker.length},}\\s*$`).test(line)) {
      if (fence.body !== null) blocks.push(trimTrailingNewlines(fence.body.join('\n')))
      fence = null
    } else {
      fence.body?.push(line)
    }
  }
  assert.equal(blocks.length, 1, `expected exactly one closed compose.yaml block, found ${blocks.length}`)
  return blocks[0]
}

const installPage = (locale) => readFileSync(join(SITE, 'content', 'docs', locale, 'operations', 'install-docker.mdx'), 'utf8')

const assertSameCompose = (ja, en, published) => {
  assert.equal(en, ja, 'the en install page prints a different compose.yaml than the ja one')
  assert.equal(trimTrailingNewlines(published), ja, 'public/compose.yaml differs from the compose.yaml of the install page')
}

const fenced = (open, body, close = open.match(/^[`~]+/)[0]) => [open, ...body, close].join('\n')
const composeFence = (body) => fenced('```yaml title="compose.yaml"', body)

test('the ja block, the en block and public/compose.yaml are the same', () => {
  const published = readFileSync(join(SITE, 'public', 'compose.yaml'), 'utf8')
  assertSameCompose(extractComposeBlock(installPage('ja')), extractComposeBlock(installPage('en')), published)
})

test('a one-character difference in any of the three fails', () => {
  const same = 'services:\n  api: {}'
  assertSameCompose(same, same, `${same}\n`)
  assert.throws(() => assertSameCompose(`${same} `, same, same))
  assert.throws(() => assertSameCompose(same, `${same} `, same))
  assert.throws(() => assertSameCompose(same, same, `${same} `))
})

test('a source with no compose block, or more than one, fails', () => {
  assert.throws(() => extractComposeBlock('# nothing here'))
  assert.throws(() => extractComposeBlock(`${composeFence(['a: 1'])}\n\n${composeFence(['a: 2'])}`))
  assert.throws(() => extractComposeBlock('```yaml title="compose.yaml"\na: 1'))
})

test('blocks with another title or language are not picked up', () => {
  const source = [fenced('```bash title=".env"', ['A=1']), fenced('```yaml title="other.yaml"', ['b: 1']), composeFence(['c: 1'])].join('\n')
  assert.equal(extractComposeBlock(source), 'c: 1')
})

test('a shorter fence inside a longer one is content, and a compose fence inside another block is not a block', () => {
  assert.equal(extractComposeBlock(fenced('````yaml title="compose.yaml"', ['a: |', '```', 'b'])), 'a: |\n```\nb')
  assert.throws(() => extractComposeBlock(fenced('````md', [composeFence(['a: 1'])])))
})

test('a tilde fence works', () => {
  assert.equal(extractComposeBlock(fenced('~~~yaml title="compose.yaml"', ['a: 1', '```'])), 'a: 1\n```')
})
