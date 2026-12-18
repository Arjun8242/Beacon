import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';

const restricted = new BlockList();
// IANA special-purpose networks, multicast and provider control-plane addresses.
for (const cidr of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.31.196.0/24', '192.52.193.0/24',
  '192.88.99.0/24', '192.168.0.0/16', '192.175.48.0/24', '198.18.0.0/15',
  '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4', '168.63.129.16/32',
  '2001::/23', '2001:db8::/32', '2002::/16', '2620:4f:8000::/48', '3fff::/20',
]) {
  const [address, prefix] = cidr.split('/');
  restricted.addSubnet(address, Number(prefix), isIP(address) === 6 ? 'ipv6' : 'ipv4');
}

const globalIPv6 = new BlockList();
globalIPv6.addSubnet('2000::', 3, 'ipv6');

function isPublic(address: string): boolean {
  if (isIP(address) === 4) return !restricted.check(address, 'ipv4');
  return isIP(address) === 6 && globalIPv6.check(address, 'ipv6') && !restricted.check(address, 'ipv6');
}

// Supply the validated answers directly to the socket, keeping the URL hostname for TLS.
const publicLookup: LookupFunction = (hostname, options, done) => {
  dns.lookup(hostname, { all: true }, (error, answers) => {
    if (error) return done(error, '');
    if (!answers.length || answers.some(({ address }) => !isPublic(address))) {
      return done(new Error('Monitor destination is restricted'), '');
    }
    if (options.all) return done(null, answers);
    done(null, answers[0].address, answers[0].family);
  });
};

// Preserve the Fetch standard's blocked ports when using Node's HTTP transport.
const blockedPorts = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95,
  101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179,
  389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601,
  636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000,
  6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

export async function probeStatus(rawUrl: string, signal: AbortSignal, method: 'GET' | 'HEAD' = 'GET'): Promise<number> {
  const url = new URL(rawUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Expected an HTTP(S) monitor URL without credentials');
  }
  if (url.port && blockedPorts.has(Number(url.port))) throw new Error('Monitor port is restricted');

  // Node skips lookup for IP literals.
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && !isPublic(host)) throw new Error('Monitor destination is restricted');

  const transport = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const request = transport.request(url, { agent: false, lookup: publicLookup, signal, method }, response => {
      const status = response.statusCode!;
      response.destroy();
      resolve(status);
    });
    request.on('error', reject);
    request.on('close', () => reject(new Error('Connection closed before response')));
    request.end();
  });
}
