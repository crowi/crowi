import http, { type IncomingMessage, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import tls from 'node:tls';
import zlib from 'node:zlib';

import { pinnedFetch } from './pinned-fetch';

const LOOPBACK_V4 = { address: '127.0.0.1', family: 4 };
const LOOPBACK_V6 = { address: '::1', family: 6 };
// `.invalid` never resolves, so a response can only come from the address passed in.
const HOST = 'pinned.invalid';

describe('pinnedFetch', () => {
  const closers: Array<() => void> = [];
  let controller: AbortController;

  beforeEach(() => {
    controller = new AbortController();
  });

  afterEach(() => {
    controller.abort();
    for (const close of closers.splice(0)) close();
  });

  const listen = async (handler: RequestListener): Promise<{ server: http.Server; port: number }> => {
    const server = http.createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    closers.push(() => {
      server.closeAllConnections();
      server.close();
    });
    return { server, port: (server.address() as AddressInfo).port };
  };

  const get = (url: string, addresses = [LOOPBACK_V4]) => pinnedFetch(url, { addresses, headers: { 'user-agent': 'test' }, signal: controller.signal });

  it('connects to the given address and keeps the host, path and query of the URL', async () => {
    let seen: IncomingMessage | undefined;
    const { port } = await listen((req, res) => {
      seen = req;
      res.writeHead(200, { 'content-type': 'text/html' }).end('hello');
    });
    const response = await get(`http://${HOST}:${port}/a/b?q=1`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/html');
    expect(await response.text()).toBe('hello');
    expect(seen?.headers.host).toBe(`${HOST}:${port}`);
    expect(seen?.url).toBe('/a/b?q=1');
    expect(seen?.headers.authorization).toBeUndefined();
  });

  it('falls back to the other family when the first address does not answer', async () => {
    const { port } = await listen((_req, res) => res.end('v4'));
    const response = await get(`http://${HOST}:${port}/`, [LOOPBACK_V6, LOOPBACK_V4]);
    expect(await response.text()).toBe('v4');
  });

  it('returns a redirect without following it', async () => {
    let requests = 0;
    const { port } = await listen((_req, res) => {
      requests += 1;
      res.writeHead(302, { location: '/next' }).end();
    });
    const response = await get(`http://${HOST}:${port}/`);
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/next');
    expect(requests).toBe(1);
  });

  it.each([
    ['gzip', zlib.gzipSync],
    ['deflate', zlib.deflateSync],
    ['br', zlib.brotliCompressSync],
  ])('decodes a %s body', async (encoding, compress) => {
    const { port } = await listen((_req, res) => res.writeHead(200, { 'content-encoding': encoding }).end(compress(Buffer.from('compressed'))));
    const response = await get(`http://${HOST}:${port}/`);
    expect(await response.text()).toBe('compressed');
  });

  it('returns a response whose status has no body', async () => {
    const { port } = await listen((_req, res) => res.writeHead(204).end());
    expect((await get(`http://${HOST}:${port}/`)).status).toBe(204);
  });

  it.each(['cancel', 'abort'])('closes the connection of an unread body on %s', async (how) => {
    let closed: Promise<unknown> | undefined;
    const { port } = await listen((_req, res) => {
      closed = new Promise((resolve) => res.on('close', () => resolve(undefined)));
      res.write('endless');
    });
    const response = await get(`http://${HOST}:${port}/`);
    if (how === 'cancel') await response.body?.cancel();
    else controller.abort();
    await closed;
  });

  it('rejects a protocol switch instead of waiting forever', async () => {
    const { port } = await listen((_req, res) => {
      res.socket?.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: other\r\n\r\n');
    });
    await expect(get(`http://${HOST}:${port}/`)).rejects.toThrow();
  });

  it('fails the body when the connection drops before its end', async () => {
    const { port } = await listen((_req, res) => {
      res.writeHead(200, { 'content-length': '100' });
      res.write('part', () => res.destroy());
    });
    const response = await get(`http://${HOST}:${port}/`);
    await expect(response.text()).rejects.toThrow();
  });

  it('refuses credentials in the URL and the ports the Fetch standard blocks', async () => {
    await expect(get(`http://user:secret@${HOST}/`)).rejects.toThrow(TypeError);
    await expect(get(`http://${HOST}:25/`)).rejects.toThrow(TypeError);
  });

  it('names the host of the URL in the TLS handshake, not the address', async () => {
    let serverName: string | undefined;
    const server = tls.createServer({
      SNICallback: (name, callback) => {
        serverName = name;
        callback(new Error('no certificate'));
      },
    });
    server.on('tlsClientError', () => undefined);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    closers.push(() => server.close());
    await expect(get(`https://${HOST}:${(server.address() as AddressInfo).port}/`)).rejects.toThrow();
    expect(serverName).toBe(HOST);
  });
});
