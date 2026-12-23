// Renders the social card images (public/og/{ja,en}.png, 1200x630) from the landing page's own hero copy.
// The images are committed because the site is a static export served by Cloudflare Pages, which picks a file's
// content type from its extension; committing them also lets the script tests check them without a build.
// Re-run after changing the hero title or the release version: `pnpm --filter @crowi/site og:generate`.
// Needs network access: the Japanese glyphs come from Noto Sans JP on Google Fonts, fetched as TTF.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ImageResponse } from 'next/og.js'
import { createElement as h } from 'react'

const SITE = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const WIDTH = 1200
const HEIGHT = 630

const SUBLINE = {
  ja: 'オープンソースの Markdown Wiki',
  en: 'Open-source Markdown wiki',
}

// The largest size at which each title keeps its two lines within the card.
const TITLE_SIZE = { ja: 76, en: 58 }

const COLORS = {
  fg: '#111a1b',
  muted: '#46595b',
  teal: '#43676b',
  from: '#e6eeed',
  to: '#ffffff',
}

const logo = `data:image/png;base64,${readFileSync(join(SITE, 'public', 'logo', 'crowi.png')).toString('base64')}`

// Without a browser user agent Google Fonts answers with TTF; satori cannot read woff2.
async function fetchFont(weight, text) {
  const css = await fetch(
    `https://fonts.googleapis.com/css2?family=Noto+Sans+JP:wght@${weight}&text=${encodeURIComponent(text)}`,
  ).then((res) => res.text())
  const url = css.match(/src: url\((.+?)\) format\('(?:truetype|opentype)'\)/)?.[1]
  if (!url) throw new Error(`Google Fonts returned no TTF for weight ${weight}:\n${css}`)
  return fetch(url).then((res) => res.arrayBuffer())
}

function card({ title, titleSize, subline, version }) {
  return h(
    'div',
    {
      style: {
        width: '100%',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        padding: '72px 88px',
        backgroundImage: `linear-gradient(135deg, ${COLORS.from} 0%, ${COLORS.to} 70%)`,
        color: COLORS.fg,
        fontFamily: 'Noto Sans JP',
      },
    },
    h('img', { src: logo, width: 300, height: 73 }),
    h(
      'div',
      { style: { display: 'flex', flexDirection: 'column' } },
      ...title.map((line) =>
        h('div', { key: line, style: { fontSize: titleSize, fontWeight: 700, lineHeight: 1.25, letterSpacing: '-0.01em' } }, line),
      ),
    ),
    h(
      'div',
      { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 30, color: COLORS.muted } },
      h('div', { style: { display: 'flex' } }, `Crowi ${version} · ${subline}`),
      h('div', { style: { display: 'flex', fontWeight: 700, color: COLORS.teal } }, 'crowi.wiki'),
    ),
  )
}

const outDir = join(SITE, 'public', 'og')
mkdirSync(outDir, { recursive: true })

for (const lang of ['ja', 'en']) {
  const dict = JSON.parse(readFileSync(join(SITE, 'src', 'dictionaries', `${lang}.json`), 'utf8'))
  const props = { title: dict.hero.title, titleSize: TITLE_SIZE[lang], subline: SUBLINE[lang], version: dict.release.version }
  const text = `${props.title.join('')}Crowi ${props.version} · ${props.subline}crowi.wiki`
  const [regular, bold] = await Promise.all([fetchFont(400, text), fetchFont(700, text)])
  const image = new ImageResponse(card(props), {
    width: WIDTH,
    height: HEIGHT,
    fonts: [
      { name: 'Noto Sans JP', data: regular, weight: 400, style: 'normal' },
      { name: 'Noto Sans JP', data: bold, weight: 700, style: 'normal' },
    ],
  })
  const file = join(outDir, `${lang}.png`)
  writeFileSync(file, Buffer.from(await image.arrayBuffer()))
  console.log(`wrote ${file}`)
}
