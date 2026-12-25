/**
 * How `@crowi/plugin-mail-smtp` treats the server's certificate, against real
 * sockets: a minimal SMTP server presenting the repository's self-signed
 * certificate, over implicit TLS and over STARTTLS, and one without TLS.
 */
import dns from 'node:dns';
import { readFileSync } from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import type { MailSender, PluginContext } from '@crowi/plugin-api';
import plugin, { buildTransport } from '@crowi/plugin-mail-smtp';
import { makeSharedPluginState } from './state-cell-test-support';

const fixture = (name: string) => readFileSync(path.join(__dirname, '../util/__fixtures__/tls', name));
const credentials = { key: fixture('localhost-key.pem'), cert: fixture('localhost-cert.pem') };

type Mode = 'implicit' | 'starttls' | 'plain';

const servers: net.Server[] = [];
const sockets = new Set<net.Socket>();

/** Accepts one message per connection and records everything the client says. */
async function smtpServer(mode: Mode): Promise<{ port: number; received: () => string }> {
  let received = '';
  const converse = (socket: net.Socket, greet: boolean) => {
    let inData = false;
    let pending = '';
    if (greet) socket.write('220 localhost ESMTP\r\n');
    socket.on('error', () => undefined);
    socket.on('data', (chunk) => {
      received += chunk.toString();
      pending += chunk.toString();
      let end = pending.indexOf('\r\n');
      while (end !== -1) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 2);
        end = pending.indexOf('\r\n');
        if (inData) {
          if (line === '.') {
            inData = false;
            socket.write('250 accepted\r\n');
          }
        } else if (/^EHLO/i.test(line)) {
          socket.write(mode === 'starttls' && !(socket instanceof tls.TLSSocket) ? '250-localhost\r\n250 STARTTLS\r\n' : '250 localhost\r\n');
        } else if (/^STARTTLS/i.test(line)) {
          socket.write('220 go ahead\r\n');
          socket.removeAllListeners('data');
          converse(new tls.TLSSocket(socket, { isServer: true, ...credentials }), false);
          return;
        } else if (/^DATA/i.test(line)) {
          inData = true;
          socket.write('354 go on\r\n');
        } else if (/^QUIT/i.test(line)) {
          socket.end('221 bye\r\n');
        } else {
          socket.write('250 ok\r\n');
        }
      }
    });
  };
  const server = mode === 'implicit' ? tls.createServer(credentials, (socket) => converse(socket, true)) : net.createServer((socket) => converse(socket, true));
  server.on('connection', (socket) => sockets.add(socket));
  server.on('tlsClientError', () => undefined);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return { port: (server.address() as AddressInfo).port, received: () => received };
}

const sharedPluginState = makeSharedPluginState();

function contextWith(config: Record<string, unknown>): PluginContext {
  const parsed = plugin.configSchema?.parse(config);
  return {
    config: () => parsed,
    log: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    state: sharedPluginState.state,
  } as unknown as PluginContext;
}

function senderFor(config: Record<string, unknown>): MailSender {
  let registered: MailSender | undefined;
  plugin.registerMailSender?.({ register: (_name: string, driver: MailSender) => (registered = driver) } as never, contextWith(config));
  if (!registered) throw new Error('no sender registered');
  return registered;
}

const message = { to: ['secret-recipient@example.com'], from: 'wiki@example.com', subject: 'Reset', text: 'secret-reset-link' };
/** The test server under an address that is not one of the names exempt from verification. */
const REMOTE = '::ffff:127.0.0.1';
const connection = (mode: Mode, port: number, host = REMOTE) => ({ host, port, secure: mode === 'implicit', user: '', password: '' });

afterEach(async () => {
  sharedPluginState.reset();
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

describe('the SMTP server certificate', () => {
  // First in the file: nodemailer caches what it resolved, and a cached localhost would hide the question.
  it('never asks a DNS server where localhost is', async () => {
    const resolve4 = jest.spyOn(dns.Resolver.prototype, 'resolve4');
    const resolve6 = jest.spyOn(dns.Resolver.prototype, 'resolve6');
    try {
      const server = await smtpServer('starttls');
      await senderFor(connection('starttls', server.port, 'localhost')).send(message);
      expect(resolve4).not.toHaveBeenCalled();
      expect(resolve6).not.toHaveBeenCalled();
    } finally {
      resolve4.mockRestore();
      resolve6.mockRestore();
    }
  });

  it.each(['implicit', 'starttls'] as const)('refuses a self-signed one by default over %s, before any of the mail is sent', async (mode) => {
    const server = await smtpServer(mode);
    const failure = await senderFor(connection(mode, server.port))
      .send(message)
      .then(
        () => undefined,
        (err: Error) => err,
      );

    expect(failure?.message).toMatch(/^The SMTP server's certificate could not be verified \([A-Z_]+\)\./);
    expect(failure?.cause).toMatchObject({ originalCode: expect.any(String) });
    expect(failure?.message).not.toMatch(/secret/);
    expect(server.received()).not.toMatch(/MAIL FROM|secret/);
  });

  it.each(['implicit', 'starttls'] as const)('sends over %s once verification is skipped, without a restart', async (mode) => {
    const server = await smtpServer(mode);
    const sender = senderFor(connection(mode, server.port));
    await expect(sender.send(message)).rejects.toThrow(/could not be verified/);

    await plugin.reconfigure?.(contextWith({ ...connection(mode, server.port), allowInvalidCertificate: true }));
    await sender.send(message);
    expect(server.received()).toContain('secret-reset-link');
  });

  it.each([
    ['implicit', 'localhost'],
    ['starttls', 'localhost'],
    ['starttls', 'LocalHost'],
    ['starttls', '127.0.0.1'],
  ] as const)('is not verified on the same machine (%s, %s)', async (mode, host) => {
    const server = await smtpServer(mode);
    await senderFor(connection(mode, server.port, host)).send(message);
    expect(server.received()).toContain('secret-reset-link');
  });

  it('is not verified on ::1 either', () => {
    expect(buildTransport({ ...connection('starttls', 25, '::1'), allowInvalidCertificate: false })?.options).toMatchObject({
      host: '::1',
      tls: { rejectUnauthorized: false },
    });
  });

  it.each([false, true])('does not matter to a server without TLS (skipped: %s)', async (allowInvalidCertificate) => {
    const server = await smtpServer('plain');
    await senderFor({ ...connection('plain', server.port), allowInvalidCertificate }).send(message);
    expect(server.received()).toContain('secret-reset-link');
  });

  it('passes any other failure through as it is', async () => {
    const server = await smtpServer('plain');
    const { port } = server;
    await new Promise((resolve) => servers.splice(0)[0].close(resolve));
    await expect(senderFor(connection('plain', port)).send(message)).rejects.toMatchObject({ code: 'ESOCKET' });
  });
});
