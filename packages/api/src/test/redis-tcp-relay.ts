import net from 'node:net';

export interface RedisTcpRelay {
  readonly url: string;
  /** Connections turned away since the last cut. */
  refused(): number;
  cut(): void;
  restore(): void;
  close(): Promise<void>;
}

/** A TCP relay in front of the test Redis, so a test can take Redis away from one engine and give it back. */
export async function startRedisRelay(target: string): Promise<RedisTcpRelay> {
  const { hostname, port } = new URL(target);
  const sockets = new Set<net.Socket>();
  let down = false;
  let refused = 0;
  const server = net.createServer((inbound) => {
    inbound.on('error', () => undefined);
    if (down) {
      refused += 1;
      inbound.destroy();
      return;
    }
    const outbound = net.connect(Number(port), hostname);
    outbound.on('error', () => undefined);
    for (const socket of [inbound, outbound]) {
      sockets.add(socket);
      socket.on('close', () => {
        sockets.delete(socket);
        inbound.destroy();
        outbound.destroy();
      });
    }
    inbound.pipe(outbound).pipe(inbound);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const drop = () => {
    for (const socket of sockets) socket.destroy();
  };
  return {
    url: `redis://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
    refused: () => refused,
    cut() {
      down = true;
      drop();
    },
    restore() {
      down = false;
    },
    async close() {
      drop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
