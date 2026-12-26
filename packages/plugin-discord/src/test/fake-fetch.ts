import type { DiscordFetch } from '../discord-api';

export interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

type Answer = () => Response;

/** A fetch that records every request and answers from the table by exact URL. */
export function fakeFetch(answers: Record<string, Answer>): { fetch: DiscordFetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const fetch: DiscordFetch = async (input, init) => {
    const url = String(input);
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    requests.push({
      url,
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body as string | undefined,
    });
    const answer = answers[url];
    if (!answer) throw new Error(`unexpected request: ${url}`);
    return answer();
  };
  return { fetch, requests };
}

export function json(body: unknown, status = 200): Answer {
  return () => new Response(JSON.stringify(body), { status });
}

export function text(body: string, status = 200): Answer {
  return () => new Response(body, { status });
}

export function throws(error: Error): Answer {
  return () => {
    throw error;
  };
}

/** What `AbortSignal.timeout` rejects with, without waiting for one to fire. */
export function timesOut(): Answer {
  return throws(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
}
