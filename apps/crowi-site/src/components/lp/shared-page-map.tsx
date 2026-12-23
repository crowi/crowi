import Image from 'next/image';
import { Fragment } from 'react';
import type { Dictionary } from '@/lib/dictionaries';
import type { Locale } from '@/lib/i18n';
import { Phrases } from './phrases';

export function SharedPageMap({ lang, sharedPage }: { lang: Locale; sharedPage: Dictionary['sharedPage'] }) {
  const { readers, document } = sharedPage;
  const nodes = [
    ['shared-page-reader--you', readers.you],
    ['shared-page-reader--teammate', readers.teammate],
    ['shared-page-reader--your-ai', readers.yourAi],
    ['shared-page-reader--teammate-ai', readers.teammateAi],
  ] as const;

  return (
    <div className="shared-page">
      <h2>
        <Phrases text={sharedPage.heading} />
      </h2>
      <figure>
        <div className="shared-page-map">
          {nodes.map(([modifier, reader]) => (
            <div key={modifier} className={`shared-page-reader ${modifier}`}>
              <strong>{reader.name}</strong>
              <span>{reader.via}</span>
            </div>
          ))}
          <div className="shared-page-document">
            <span>{document.label}</span>
            <strong>{document.title}</strong>
            <code>
              {document.path.map((segment) => (
                <Fragment key={segment}>
                  {segment}
                  <wbr />
                </Fragment>
              ))}
            </code>
            <Image src={`/lp/shared-page-${lang}.webp`} alt={sharedPage.screenshotAlt} width={1050} height={252} />
          </div>
        </div>
        <figcaption>{sharedPage.caption}</figcaption>
      </figure>
    </div>
  );
}
