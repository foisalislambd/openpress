import { lookup } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';

/**
 * Hosts OpenPress will connect to on behalf of plugins, imports, and webhooks.
 * A name that looks public is not enough: the connection itself uses a DNS
 * lookup that refuses private, loopback, and link-local answers.
 */

export function isPublicHostname(host: string) {
  let name = host.trim().toLowerCase().replace(/\.$/, '');
  if (name.startsWith('[') && name.endsWith(']')) name = name.slice(1, -1);
  if (!name || name === 'localhost' || name.endsWith('.localhost')) return false;
  if (name.endsWith('.local') || name.endsWith('.internal') || name.endsWith('.localdomain')) return false;
  if (name.includes('%')) return false;
  if (isIP(name)) return isPublicIp(name);
  if (name.includes(':')) return false;
  if (/^\d+$/.test(name) || name.startsWith('0x')) return false;
  if (!/^[a-z0-9.-]+$/.test(name) || !name.includes('.') || !/[a-z]/.test(name)) return false;
  if (name.startsWith('.') || name.startsWith('-') || name.includes('..')) return false;
  return true;
}

/** IPv4 ranges that are not ordinary public unicast (RFC 6890 and friends). */
const BLOCKED_V4: readonly (readonly [string, number])[] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.31.196.0', 24],
  ['192.52.193.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['192.175.48.0', 24],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

function ipv4Bytes(address: string): number[] | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  const bytes: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    bytes.push(value);
  }
  return bytes;
}

function inPrefix(bytes: readonly number[], network: readonly number[], prefix: number) {
  for (let bit = 0; bit < prefix; bit += 1) {
    const byte = Math.floor(bit / 8);
    const mask = 0x80 >> (bit % 8);
    if ((bytes[byte] & mask) !== (network[byte] & mask)) return false;
  }
  return true;
}

function isPublicIpv4Bytes(bytes: readonly number[]) {
  return !BLOCKED_V4.some(([network, prefix]) => {
    const base = ipv4Bytes(network);
    return base !== null && inPrefix(bytes, base, prefix);
  });
}

/**
 * Normalizes an IPv6 literal to its 16 bytes. Handles `::` compression and a
 * dotted-quad tail, so `::ffff:7f00:1` and `::ffff:127.0.0.1` are the same
 * address here (resolvers canonicalize the mapped form to hex).
 */
export function ipv6Bytes(address: string): number[] | null {
  let value = address.trim().toLowerCase();
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  const zone = value.indexOf('%');
  if (zone >= 0) value = value.slice(0, zone);
  if (!value.includes(':')) return null;
  const lastColon = value.lastIndexOf(':');
  const tail = value.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = ipv4Bytes(tail);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    value = `${value.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = value.split('::');
  if (halves.length > 2) return null;
  const parseGroups = (text: string): number[] | null => {
    if (text === '') return [];
    const groups: number[] = [];
    for (const group of text.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
      groups.push(parseInt(group, 16));
    }
    return groups;
  };
  const left = parseGroups(halves[0]);
  const right = halves.length === 2 ? parseGroups(halves[1]) : [];
  if (!left || !right) return null;
  let groups: number[];
  if (halves.length === 2) {
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...Array.from({ length: missing }, () => 0), ...right];
  } else {
    if (left.length !== 8) return null;
    groups = left;
  }
  const bytes: number[] = [];
  for (const group of groups) bytes.push(group >> 8, group & 0xff);
  return bytes;
}

function v6Prefix(address: string, prefix: number): readonly [number[], number] {
  return [ipv6Bytes(address) as number[], prefix];
}

/** Special-purpose ranges inside global unicast 2000::/3. */
const BLOCKED_V6_SPECIAL: readonly (readonly [number[], number])[] = [
  v6Prefix('2001::', 32), // Teredo
  v6Prefix('2001:2::', 48), // benchmarking
  v6Prefix('2001:db8::', 32), // documentation
  v6Prefix('2001:10::', 28), // ORCHID (deprecated)
  v6Prefix('2001:20::', 28), // ORCHIDv2
  v6Prefix('2002::', 16), // 6to4
  v6Prefix('3fff::', 20), // documentation
  v6Prefix('2001:1::1', 128),
  v6Prefix('2001:1::2', 128),
  v6Prefix('2001:3::', 32), // AMT
  v6Prefix('2001:4:112::', 48), // AS112
  v6Prefix('2001:5::', 32), // LISP EID
];

/** Translation prefixes embedding an IPv4 address; always refused. */
const BLOCKED_V6_TRANSLATION: readonly (readonly [number[], number])[] = [
  v6Prefix('64:ff9b::', 96), // NAT64 well-known
  v6Prefix('64:ff9b:1::', 48), // NAT64 local-use
];

export function isPublicIp(address: string) {
  const version = isIP(address);
  if (version === 4) {
    const bytes = ipv4Bytes(address);
    return bytes !== null && isPublicIpv4Bytes(bytes);
  }
  if (version !== 6) return false;
  const bytes = ipv6Bytes(address);
  if (!bytes) return false;
  // IPv4-mapped (::ffff:0:0/96) and IPv4-translated (::ffff:0:0:0/96): the
  // connection reaches the embedded IPv4 address, so judge that address.
  const mapped =
    bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
  const translated =
    bytes.slice(0, 8).every((byte) => byte === 0) &&
    bytes[8] === 0xff &&
    bytes[9] === 0xff &&
    bytes[10] === 0 &&
    bytes[11] === 0;
  if (mapped || translated) return isPublicIpv4Bytes(bytes.slice(12));
  if (BLOCKED_V6_TRANSLATION.some(([network, prefix]) => inPrefix(bytes, network, prefix))) {
    return false;
  }
  // Allow only global unicast 2000::/3 minus specials. This refuses loopback,
  // unspecified, unique-local, link-local, multicast, discard (100::/64),
  // documentation, and every other non-global range.
  const globalUnicast = v6Prefix('2000::', 3);
  if (!inPrefix(bytes, globalUnicast[0], globalUnicast[1])) return false;
  if (BLOCKED_V6_SPECIAL.some(([network, prefix]) => inPrefix(bytes, network, prefix))) {
    return false;
  }
  return true;
}

export function hostAllowed(hostname: string, allowlist: string[]) {
  const host = hostname.toLowerCase();
  if (!isPublicHostname(host)) return false;
  return allowlist.some((entry) => {
    const rule = entry.toLowerCase();
    if (rule.startsWith('*.')) return host === rule.slice(2) || host.endsWith(rule.slice(1));
    return host === rule;
  });
}

export interface PublicResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

export interface RequestPublicOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  /** Total deadline for DNS + connect + response, not socket inactivity. */
  timeoutMs?: number;
  maxBytes?: number;
  /** When set, only these destination ports may be contacted. */
  allowedPorts?: readonly number[];
}

export function requestPublic(target: string, init: RequestPublicOptions = {}): Promise<PublicResponse> {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return Promise.reject(new Error('Invalid URL'));
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return Promise.reject(new Error('Only HTTP(S) URLs are allowed'));
  }
  if (url.username || url.password) return Promise.reject(new Error('URLs with credentials are not allowed'));
  if (!isPublicHostname(url.hostname)) return Promise.reject(new Error('refused non-public URL'));
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  if (init.allowedPorts && !init.allowedPorts.includes(port)) {
    return Promise.reject(new Error(`refused port ${port}`));
  }
  const lib = url.protocol === 'https:' ? https : http;
  const maxBytes = init.maxBytes ?? 1_000_000;
  const timeoutMs =
    typeof init.timeoutMs === 'number' && Number.isFinite(init.timeoutMs) && init.timeoutMs > 0
      ? Math.min(Math.max(Math.floor(init.timeoutMs), 100), 120_000)
      : 10_000;
  return new Promise((resolve, reject) => {
    let settled = false;
    let deadline: NodeJS.Timeout;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      fn();
    };
    const req = lib.request(
      url,
      {
        method: init.method ?? 'GET',
        headers: init.headers,
        lookup: publicLookup,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            finish(() => reject(new Error('response too large')));
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', (error) => finish(() => reject(error)));
        res.on('aborted', () => finish(() => reject(new Error('response aborted'))));
        res.on('end', () => {
          const headers: Record<string, string> = {};
          for (const [key, value] of Object.entries(res.headers)) {
            if (typeof value === 'string') headers[key] = value;
            else if (Array.isArray(value)) headers[key] = value.join(', ');
          }
          finish(() => resolve({ status: res.statusCode ?? 0, headers, body: Buffer.concat(chunks) }));
        });
      },
    );
    // Total deadline: a slow-drip response must not hold the caller past it.
    deadline = setTimeout(() => {
      finish(() => reject(new Error('timeout')));
      req.destroy(new Error('timeout'));
    }, timeoutMs);
    deadline.unref?.();
    req.on('timeout', () => {
      finish(() => reject(new Error('timeout')));
      req.destroy(new Error('timeout'));
    });
    req.on('error', (error) => finish(() => reject(error)));
    if (init.body) req.write(init.body);
    req.end();
  });
}

const publicLookup: LookupFunction = (hostname, options, callback) => {
  const done = typeof options === 'function' ? options : callback;
  const wantsAll = typeof options === 'object' && options !== null && options.all === true;
  type AllCallback = (err: Error | null, addresses: { address: string; family: number }[]) => void;
  const fail = (error: Error) => {
    if (wantsAll) (done as AllCallback)(error, []);
    else done(error, '', 4);
  };
  if (!isPublicHostname(hostname)) {
    fail(new Error('refused non-public URL'));
    return;
  }
  if (isIP(hostname)) {
    if (!isPublicIp(hostname)) {
      fail(new Error('refused non-public address'));
      return;
    }
    const family = isIP(hostname);
    if (wantsAll) (done as AllCallback)(null, [{ address: hostname, family }]);
    else done(null, hostname, family);
    return;
  }
  lookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
    if (error || !Array.isArray(addresses) || addresses.length === 0) {
      fail(error ?? new Error('lookup failed'));
      return;
    }
    if (addresses.some((item) => !isPublicIp(item.address))) {
      fail(new Error('refused non-public address'));
      return;
    }
    if (wantsAll) {
      (done as AllCallback)(
        null,
        addresses.map((item) => ({ address: item.address, family: item.family })),
      );
      return;
    }
    const chosen = addresses[0];
    done(null, chosen.address, chosen.family);
  });
};
