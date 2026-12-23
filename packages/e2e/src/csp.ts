import type { Page } from '@playwright/test';

export interface CspViolation {
  /** The page the violation was observed on. */
  url: string;
  detail: string;
}

const BINDING = '__crowiCspViolation';

/**
 * Collect every CSP violation `page` reports from now on, across navigations.
 * Call before the first `goto`. Returns a reader for what has been collected.
 * `frame-ancestors` is left out: it is about who may embed a document, not
 * about what the app loads.
 */
export async function watchCspViolations(page: Page): Promise<() => CspViolation[]> {
  const violations: CspViolation[] = [];
  const record = (url: string, detail: string) => {
    if (!detail.includes('frame-ancestors')) violations.push({ url, detail });
  };

  await page.exposeBinding(BINDING, (source, detail: string) => record(source.frame.url(), detail));
  await page.addInitScript((binding) => {
    // Frame documents carry their own policies; what the app blocks fires on the top document.
    if (window.top !== window) return;
    document.addEventListener('securitypolicyviolation', (event) => {
      const report = (window as unknown as Record<string, (detail: string) => void>)[binding];
      report?.(`${event.effectiveDirective} blocked ${event.blockedURI || 'inline'} (${event.sourceFile}:${event.lineNumber})`);
    });
  }, BINDING);
  page.on('console', (message) => {
    const text = message.text();
    if (/Refused to|Content Security Policy/.test(text)) record(page.url(), text);
  });

  return () => violations;
}
