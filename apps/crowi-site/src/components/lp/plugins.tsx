import type { ReactNode } from 'react';
import type { Dictionary } from '@/lib/dictionaries';
import type { Locale } from '@/lib/i18n';
import lpLinks from '@/lib/lp-links.json';
import { Phrases } from './phrases';

const K = ({ children }: { children: ReactNode }) => <span className="lp-code-keyword">{children}</span>;
const S = ({ children }: { children: ReactNode }) => <span className="lp-code-string">{children}</span>;
const J = ({ children }: { children: ReactNode }) => <span className="lp-link-color">{children}</span>;

export function Plugins({ lang, plugins }: { lang: Locale; plugins: Dictionary['plugins'] }) {
  const { sample, config } = plugins;
  return (
    <section id="plugins" className="scroll-mt-14 border-t border-[var(--cw-line)] bg-[var(--cw-bg-soft)] py-20 min-[761px]:py-28">
      <div className="lp-wrap grid grid-cols-[repeat(auto-fit,minmax(min(100%,420px),1fr))] items-start gap-14">
        <div className="flex min-w-0 flex-col gap-5">
          <p className="lp-eyebrow">{plugins.eyebrow}</p>
          <h2 className="lp-h2">
            <Phrases text={plugins.title} />
          </h2>
          <p className="text-[17px] text-[var(--cw-fg-soft)]">{plugins.lead}</p>
          <ul className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,220px),1fr))] gap-3">
            {plugins.items.map((item) => (
              <li key={item.name} className="rounded-xl border border-[var(--cw-line)] bg-[var(--cw-bg)] p-4">
                <p className="font-semibold">{item.name}</p>
                <p className="text-sm text-[var(--cw-muted)]">{item.value}</p>
              </li>
            ))}
          </ul>
          <p className="text-sm text-[var(--cw-muted)]">
            {plugins.compat}{' '}
            <a href={`/${lang}/docs/${lpLinks.docs.pluginsDeveloping}`} className="lp-link underline">
              {plugins.compatLink}
            </a>
          </p>
        </div>

        <div className="flex min-w-0 flex-col gap-4">
          <div className="lp-code-frame overflow-clip rounded-2xl shadow-[0_30px_60px_-40px_rgb(30_47_49/0.5)]">
            <h3 className="border-b border-[var(--cw-trust-line)] px-5 py-3.5 text-[13px] font-semibold text-[var(--cw-trust-soft)]">
              <Phrases text={sample.title} />
            </h3>
            {/* Focusable because a horizontally scrollable block has to be reachable by keyboard. */}
            <pre tabIndex={0} className="overflow-x-auto px-5.5 py-5 font-mono text-[12.5px] leading-[1.75]">
              <code>
                <K>import</K>
                {' { createOidcDriver, '}
                <K>type</K>
                {' CrowiPlugin } '}
                <K>from</K> <S>'@crowi/plugin-api'</S>
                {'\n'}
                <K>import</K>
                {' { z } '}
                <K>from</K> <S>'zod/v3'</S>
                {'\n\n'}
                <K>const</K>
                {' plugin: CrowiPlugin = {\n  name: '}
                <S>'@example/crowi-plugin-sso'</S>
                {',\n  version: '}
                <S>'1.0.0'</S>
                {',\n  configSchema: z.object({\n    clientId: z.string().default('}
                <S>''</S>
                {'),\n    clientSecret: z.string().describe('}
                <S>'@sensitive'</S>
                {').default('}
                <S>''</S>
                {'),\n  }),\n  registerAuth: (registry, ctx) => {\n    registry.register('}
                <S>'example-sso'</S>
                {', createOidcDriver({\n      buttonLabel: '}
                <S>'{sample.buttonLabel}'</S>
                {',\n      discoveryUrl: '}
                <S>'https://id.example.com/.well-known/openid-configuration'</S>
                {',\n      getClientConfig: () => {\n        '}
                <K>const</K>
                {' { clientId, clientSecret } = ctx.config<{ clientId: string; clientSecret: string }>()\n        '}
                <K>return</K>
                {' clientId && clientSecret ? { clientId, clientSecret } : '}
                <K>null</K>
                {'\n      },\n    }))\n  },\n}\n'}
                <K>export default</K>
                {' plugin'}
              </code>
            </pre>
          </div>
          <div className="overflow-clip rounded-xl border border-[var(--cw-line)] bg-[var(--cw-bg)]">
            <h3 className="border-b border-[var(--cw-line)] px-4.5 py-2.5 font-mono text-xs font-semibold text-[var(--cw-muted)]">{config.title}</h3>
            {/* Focusable because a horizontally scrollable block has to be reachable by keyboard. */}
            <pre tabIndex={0} className="overflow-x-auto px-4.5 py-3.5 font-mono text-[12.5px] leading-[1.75]">
              <code>
                {'{\n  "plugins": ['}
                <J>"@crowi/plugin-storage-aws-s3"</J>
                {', '}
                <J>"@example/crowi-plugin-sso"</J>
                {'],\n  "storage": { "driver": '}
                <J>"s3"</J>
                {' }\n}'}
              </code>
            </pre>
          </div>
          <p className="text-sm text-[var(--cw-fg-soft)]">{plugins.note}</p>
        </div>
      </div>
    </section>
  );
}
