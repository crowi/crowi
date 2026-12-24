import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { Customers } from '@/components/lp/customers';
import { Features } from '@/components/lp/features';
import { Hero } from '@/components/lp/hero';
import { LpFooter } from '@/components/lp/lp-footer';
import { OpenSource } from '@/components/lp/open-source';
import { Plugins } from '@/components/lp/plugins';
import { ProofStrip } from '@/components/lp/proof-strip';
import { Releases } from '@/components/lp/releases';
import { Roadmap } from '@/components/lp/roadmap';
import { SelfHosted } from '@/components/lp/self-hosted';
import { SharedPageMap } from '@/components/lp/shared-page-map';
import { Trust } from '@/components/lp/trust';
import { UseCases } from '@/components/lp/use-cases';
import { Video } from '@/components/lp/video';
import { WhyMarkdown } from '@/components/lp/why-markdown';
import { getDictionary } from '@/lib/dictionaries';
import { isLocale, locales } from '@/lib/i18n';
import { getRecentReleases } from '@/lib/releases';
import { socialMetadata } from '@/lib/social-metadata';

export async function generateMetadata({ params }: { params: Promise<{ lang: string }> }): Promise<Metadata> {
  const { lang } = await params;
  if (!isLocale(lang)) notFound();
  const { meta, release } = await getDictionary(lang);
  // `absolute`: the title already names Crowi, so the site-wide "| Crowi" suffix is not appended.
  const title = `Crowi ${release.version} — ${meta.title}`;
  return {
    title: { absolute: title },
    description: meta.description,
    ...socialMetadata({ lang, title, description: meta.description, paths: Object.fromEntries(locales.map((locale) => [locale, `/${locale}`])) }),
  };
}

export default async function MarketingHome({ params }: { params: Promise<{ lang: string }> }) {
  const { lang } = await params;
  if (!isLocale(lang)) notFound();
  const dict = await getDictionary(lang);
  const recentReleases = await getRecentReleases();

  return (
    <div className="flex flex-1 flex-col bg-[var(--cw-bg)] leading-[1.7] [word-break:auto-phrase] text-[var(--cw-fg)]">
      <Hero lang={lang} hero={dict.hero} release={dict.release}>
        <SharedPageMap lang={lang} sharedPage={dict.sharedPage} />
      </Hero>
      <ProofStrip proof={dict.proof} />
      <Video lang={lang} video={dict.video} />
      <WhyMarkdown whyMarkdown={dict.whyMarkdown} />
      <UseCases useCases={dict.useCases} />
      <Trust lang={lang} trust={dict.trust} />
      <Features lang={lang} features={dict.features} />
      <SelfHosted lang={lang} start={dict.start} />
      <Plugins lang={lang} plugins={dict.plugins} />
      <Releases lang={lang} releases={dict.releases} cards={recentReleases} />
      <Roadmap roadmap={dict.roadmap} releaseVersion={dict.release.version} />
      <Customers lang={lang} customers={dict.customers} />
      <OpenSource openSource={dict.openSource} />
      <LpFooter lang={lang} footer={dict.footer} />
    </div>
  );
}
