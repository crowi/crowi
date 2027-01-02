import { CROWI_MCP_CLIENT_ID } from '@crowi/api-contract';
import { Bot, Globe, SquareTerminal } from 'lucide-react';

import { AntigravityMark, AppleMark, ClaudeMark, GrokMark, MuseMark, OpenAiMark, PerplexityMark } from '@/components/connected-app-marks';
import type { AiServiceHost } from '@/lib/ai-service-hosts';

type Icon = (props: { className?: string }) => React.ReactNode;

const MARK_BY_HOST: Record<AiServiceHost, Icon> = {
  'chatgpt.com': OpenAiMark,
  'claude.ai': ClaudeMark,
  'muse.ai': MuseMark,
  'www.perplexity.ai': PerplexityMark,
  'grok.com': GrokMark,
  'antigravity.google': AntigravityMark,
};

const ICON_BY_CLIENT_ID: Record<string, Icon> = {
  'crowi-ios': AppleMark,
  'crowi-cli': SquareTerminal,
  [CROWI_MCP_CLIENT_ID]: Bot,
};

const ICONS: Record<string, Icon> = { ...MARK_BY_HOST, ...ICON_BY_CLIENT_ID, unknown: Globe };

const iconKey = (host: string | null, clientId = ''): string => {
  const [table, key] = host === null ? [ICON_BY_CLIENT_ID, clientId] : [MARK_BY_HOST, host];
  return Object.hasOwn(table, key) ? key : 'unknown';
};

/**
 * The icon of an app connected over OAuth. Chosen by the host the server
 * verified, or by the id of an app Crowi ships, and never by the app's name:
 * the name comes from the app itself, so it could claim another vendor's mark.
 */
export function ConnectedAppIcon({ clientId, host, className = 'size-4' }: { clientId?: string; host: string | null; className?: string }) {
  const Mark = ICONS[iconKey(host, clientId)];
  return <Mark className={`shrink-0 ${className}`} aria-hidden />;
}
