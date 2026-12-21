import dns from 'node:dns';
import http from 'node:http';
import net, { type AddressInfo, type LookupFunction } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { CreateMonitorSchema } from 'shared';
import { probeStatus } from '../../apps/worker/src/processor/probeStatus';

afterEach(() => vi.restoreAllMocks());

it.each([
  'http://127.0.0.1', 'http://10.1.2.3', 'http://169.254.169.254',
  'https://168.63.129.16', 'http://224.0.0.1', 'http://[::1]', 'https://[fd00::1]',
  'http://[::ffff:127.0.0.1]', 'https://[3fff::1]', 'https://[2002::1]',
  'file:///tmp/check', 'http://user:secret@target.test', 'http://target.test:25',
])('rejects restricted target %s before opening a socket', async url => {
  const connect = vi.spyOn(net.Socket.prototype, 'connect');
  await expect(probeStatus(url, AbortSignal.timeout(1000))).rejects.toThrow();
  expect(connect).not.toHaveBeenCalled();
});

it('rejects a non-HTTP scheme in the API schema', () => {
  expect(CreateMonitorSchema.safeParse({ name: 'test', url: 'ftp://target.test' }).success).toBe(false);
  expect(CreateMonitorSchema.safeParse({ name: 'test', url: 'https://target.test', method: 'POST' }).success).toBe(false);
  expect(CreateMonitorSchema.parse({ name: 'test', url: 'https://target.test', method: 'HEAD' }).method).toBe('HEAD');
});

it('rejects the entire DNS answer if any destination is restricted', async () => {
  vi.spyOn(dns, 'lookup').mockImplementation((_host, _options, callback) => callback(null, [
    { address: '8.8.8.8', family: 4 }, { address: 'fe80::1', family: 6 },
  ]));
  await expect(probeStatus('https://target.test', AbortSignal.timeout(1000)))
    .rejects.toThrow('Monitor destination is restricted');
});

it.each([{ status: 200, method: 'GET' }, { status: 200, method: 'HEAD' }, { status: 302, method: 'GET' }] as const)('reads HTTP $status with $method from a pinned connection and closes after headers', async ({ status, method }) => {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.headers.host}`);
    res.writeHead(status, { Location: 'http://127.0.0.1/' });
    res.flushHeaders(); // The probe must finish even if the response body never does.
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const address = '8.8.8.8';
  const lookup = vi.spyOn(dns, 'lookup').mockImplementation((_host, _options, callback) =>
    callback(null, [{ address, family: 4 }]));

  // Inspect the transport's actual lookup result, then route only the test socket to our server.
  let pinned: unknown;
  vi.spyOn(http.Agent.prototype, 'createConnection').mockImplementation(options => {
    const checked = options.lookup as LookupFunction;
    return net.connect({
      host: options.host, port, autoSelectFamily: false,
      lookup(host, opts, done) {
        checked(host, opts, (err, result) => {
          pinned = result;
          done(err, '127.0.0.1', 4);
        });
      },
    });
  });
  try {
    await expect(probeStatus(`http://target.test:${port}/`, AbortSignal.timeout(1000), method)).resolves.toBe(status);
    expect(pinned).toBe(address);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([`${method} target.test:${port}`]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('honors the deadline while DNS is pending', async () => {
  vi.spyOn(dns, 'lookup').mockImplementation(() => {});
  await expect(probeStatus('http://target.test', AbortSignal.timeout(20))).rejects.toMatchObject({ name: 'AbortError' });
});


it('closes a streaming response before returning its status', async () => {
  let connectionClosed!: () => void;
  const closed = new Promise<void>(resolve => { connectionClosed = resolve; });
  const server = http.createServer((_req, response) => {
    response.writeHead(200);
    response.write('still streaming');
  });
  server.on('connection', socket => socket.once('close', connectionClosed));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  vi.spyOn(http.Agent.prototype, 'createConnection').mockImplementation(() => net.connect(port, '127.0.0.1'));
  try {
    await expect(probeStatus(`http://8.8.8.8:${port}/`, AbortSignal.timeout(1000))).resolves.toBe(200);
    await expect(Promise.race([closed.then(() => 'closed'), new Promise(resolve => setTimeout(() => resolve('open'), 500))])).resolves.toBe('closed');
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('stops waiting when response headers exceed the total deadline', async () => {
  const server = http.createServer(() => {});
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  vi.spyOn(http.Agent.prototype, 'createConnection').mockImplementation(() => net.connect(port, '127.0.0.1'));
  try {
    await expect(probeStatus(`http://8.8.8.8:${port}/`, AbortSignal.timeout(30)))
      .rejects.toMatchObject({ name: 'AbortError' });
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
