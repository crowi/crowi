import Image from 'next/image';
import type { Dictionary } from '@/lib/dictionaries';
import type { Locale } from '@/lib/i18n';
import { type Customer, customers } from '@/lib/lp-customers.mjs';
import lpLinks from '@/lib/lp-links.json';
import { Phrases } from './phrases';

const LOGO_CLASS = 'h-10 w-auto';

function Logo({ customer, alt }: { customer: Customer; alt: string }) {
  const src = (file: string) => `/lp/customers/${file}`;
  const { width, height } = customer;
  if (!customer.logoDark) return <Image src={src(customer.logo)} alt={alt} width={width} height={height} className={LOGO_CLASS} />;
  // Only the variant for the current theme is displayed, and a lazy image that is not displayed is never fetched.
  return (
    <>
      <Image src={src(customer.logo)} alt={alt} width={width} height={height} className={`cw-logo-light ${LOGO_CLASS}`} />
      <Image src={src(customer.logoDark)} alt={alt} width={width} height={height} className={`cw-logo-dark ${LOGO_CLASS}`} />
    </>
  );
}

export function Customers({ lang, customers: text }: { lang: Locale; customers: Dictionary['customers'] }) {
  return (
    <section id="customers" className="scroll-mt-14 pt-16 min-[761px]:pt-20">
      <div className="lp-wrap flex flex-col items-center gap-8 text-center">
        {customers.length > 0 && (
          <>
            <h2 className="text-[22px] font-bold text-balance">
              <Phrases text={text.title} />
            </h2>
            <ul className="flex flex-wrap items-center justify-center gap-x-14 gap-y-8">
              {customers.map((customer) => {
                const alt = customer.name[lang];
                return (
                  <li
                    key={customer.logo}
                    className="opacity-80 transition-opacity duration-200 hover:opacity-100 has-focus-visible:opacity-100 motion-reduce:transition-none"
                  >
                    {customer.url ? (
                      <a href={customer.url} target="_blank" rel="noopener" className="block rounded-md">
                        <Logo customer={customer} alt={alt} />
                      </a>
                    ) : (
                      <Logo customer={customer} alt={alt} />
                    )}
                  </li>
                );
              })}
            </ul>
          </>
        )}
        <div className="flex flex-col items-center gap-2">
          <p className="max-w-[560px] text-[15px] text-[var(--cw-fg-soft)]">{text.inviteLead}</p>
          <a href={lpLinks.external.customerLogo} target="_blank" rel="noreferrer" className="lp-link font-semibold">
            {text.cta}
          </a>
        </div>
      </div>
    </section>
  );
}
