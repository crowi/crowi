import type { ComponentProps } from 'react';
import defaultMdxComponents from 'fumadocs-ui/mdx';
import { DocsBody, DocsDescription, DocsPage, DocsTitle } from 'fumadocs-ui/page';
import { notFound } from 'next/navigation';
import { getDictionary } from '@/lib/dictionaries';
import { isLocale, locales } from '@/lib/i18n';
import { socialMetadata } from '@/lib/social-metadata';
import { source } from '@/lib/source';

export default async function Page({ params }: { params: Promise<{ lang: string; slug?: string[] }> }) {
  const { lang, slug } = await params;
  if (!isLocale(lang)) notFound();

  const page = source.getPage(slug, lang);
  if (!page) notFound();

  const MDX = page.data.body;
  const { since } = page.data;
  const { docsPage } = await getDictionary(lang);

  // Resolve file-relative MDX links (e.g. ./encryption) against the page's
  // own URL — which already carries the locale prefix — instead of letting
  // the browser resolve them against the rendered path (which 404s under
  // `trailingSlash: false`, where /{lang}/docs has no trailing slash).
  //
  // The base must match the page's *source directory* so authoring uses the
  // standard markdown convention: `./sibling` = same folder, `../other/x` =
  // sibling folder. A folder-index page (the docs root, or any page that has
  // descendant pages) owns its URL as a directory, so its base is `url + /`.
  // A leaf page lives *inside* its parent folder, so its base strips the last
  // URL segment — otherwise `./sibling` would wrongly resolve to a child path
  // (e.g. /docs/operations/configuration/encryption instead of
  // /docs/operations/encryption).
  const isFolderIndex = source.getPages(lang).some((p) => p.url.startsWith(`${page.url}/`));
  const base = isFolderIndex ? `${page.url}/` : page.url.slice(0, page.url.lastIndexOf('/') + 1);
  const DefaultAnchor = defaultMdxComponents.a ?? 'a';
  const components = {
    ...defaultMdxComponents,
    a: ({ href, ...props }: ComponentProps<'a'>) => {
      let resolved = href;
      if (href && /^\.\.?\//.test(href)) {
        const url = new URL(href, `http://_${base}`);
        resolved = `${url.pathname}${url.search}${url.hash}`;
      }
      return <DefaultAnchor href={resolved} {...props} />;
    },
  };

  return (
    <DocsPage toc={page.data.toc} full={page.data.full}>
      <DocsTitle>{page.data.title}</DocsTitle>
      {since && (
        <span data-docs-since className="w-fit rounded-full bg-fd-primary px-2.5 py-0.5 text-xs font-semibold text-fd-primary-foreground">
          {docsPage.since.replace('{version}', since)}
        </span>
      )}
      <DocsDescription>{page.data.description}</DocsDescription>
      <DocsBody>
        <MDX components={components} />
      </DocsBody>
    </DocsPage>
  );
}

export function generateStaticParams() {
  return source.generateParams();
}

export async function generateMetadata({ params }: { params: Promise<{ lang: string; slug?: string[] }> }) {
  const { lang, slug } = await params;
  if (!isLocale(lang)) return {};
  const page = source.getPage(slug, lang);
  if (!page) return {};
  const paths = Object.fromEntries(
    locales.flatMap((locale) => {
      const localized = source.getPage(slug, locale);
      return localized ? [[locale, localized.url]] : [];
    }),
  );
  return {
    title: page.data.title,
    description: page.data.description,
    // The page title gets the site-wide "| Crowi" suffix; the card title carries it too.
    ...socialMetadata({ lang, title: `${page.data.title} | Crowi`, description: page.data.description, paths, type: 'article' }),
  };
}
