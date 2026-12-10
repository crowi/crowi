import { HomeLayout } from 'fumadocs-ui/layouts/home';
import { notFound } from 'next/navigation';
import type { ReactNode } from 'react';
import { getDictionary } from '@/lib/dictionaries';
import { isLocale } from '@/lib/i18n';
import { homeOptions } from '@/lib/layout-options';

export default async function MarketingLayout({ params, children }: { params: Promise<{ lang: string }>; children: ReactNode }) {
  const { lang } = await params;
  if (!isLocale(lang)) notFound();
  const { nav } = await getDictionary(lang);
  return <HomeLayout {...homeOptions(lang, nav)}>{children}</HomeLayout>;
}
