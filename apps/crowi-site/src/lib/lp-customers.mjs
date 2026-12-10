// The organizations shown in the "Organizations using Crowi" section of the landing page. Plain JS so that the node
// test of scripts/site-lp.test.mjs can import it without a build step.
//
// Adding an organization (after its request issue, made from .github/ISSUE_TEMPLATE/customer-logo.yml, is approved):
// 1. Put the logo under apps/crowi-site/public/lp/customers/ as `<slug>.webp`, `.png` or `.svg` (lowercase letters,
//    digits and hyphens). Use a transparent background, crop it to the mark, keep it under 100 KB, and make it at
//    least 400 px wide (it is drawn about 40 px tall, so 2x screens need the extra pixels).
// 2. If the logo does not read on a dark background, add a variant for the dark theme as `<slug>-dark.<ext>` or
//    `<slug>-white.<ext>` with the same pixel size, and name it in `logoDark`.
// 3. Add an entry below. `width` and `height` are the image's pixel size; they reserve the space before it loads.
//    `name` is the organization's name in each locale and becomes the image's alt text. `url` is optional.
// 4. Run `pnpm test:scripts`: it checks every field and that each named file exists.
// Avoid file names containing words the landing page test bans (see SOURCE_BANNED in scripts/site-lp.test.mjs).
// Removing an organization is deleting its entry and its files.

/**
 * @typedef {{
 *   name: { ja: string, en: string },
 *   logo: string,
 *   logoDark?: string,
 *   url?: string,
 *   width: number,
 *   height: number,
 * }} Customer
 */

/** @type {Customer[]} */
export const customers = [
  {
    name: { ja: '合同会社アルモハ', en: 'almoha LLC' },
    logo: 'almoha.webp',
    logoDark: 'almoha-white.webp',
    url: 'https://almoha.com',
    width: 2000,
    height: 381,
  },
];
