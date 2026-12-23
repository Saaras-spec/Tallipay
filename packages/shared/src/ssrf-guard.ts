import dns from 'node:dns/promises';
import net from 'node:net';

export class SsrfValidationError extends Error {
  constructor(
    public readonly code:
      | 'INVALID_URL'
      | 'INSECURE_PROTOCOL'
      | 'EMBEDDED_CREDENTIALS'
      | 'DISALLOWED_HOST'
      | 'DISALLOWED_IP'
      | 'DNS_RESOLUTION_FAILED',
    message: string,
  ) {
    super(message);
    this.name = 'SsrfValidationError';
  }
}

export interface DnsLookupRecord {
  address: string;
  family: 4 | 6;
}

export type DnsLookupAllFn = (hostname: string) => Promise<DnsLookupRecord[]>;

const defaultDnsLookup: DnsLookupAllFn = async (hostname: string) => {
  const results = await dns.lookup(hostname, { all: true, verbatim: true });
  return results.map((r) => ({
    address: r.address,
    family: (r.family === 6 ? 6 : 4) as 4 | 6,
  }));
};

function ipv4ToInt(ip: string): number {
  const parts = ip.split('.').map(Number);
  return (
    ((parts[0]! << 24) |
      (parts[1]! << 16) |
      (parts[2]! << 8) |
      parts[3]!) >>>
    0
  );
}

function inCidr4(ipInt: number, base: string, prefixLen: number): boolean {
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
  return (ipInt & mask) === (ipv4ToInt(base) & mask);
}

export function isDisallowedIpv4(ip: string): boolean {
  if (net.isIPv4(ip) === false) return true;
  const n = ipv4ToInt(ip);
  return (
    inCidr4(n, '0.0.0.0', 8) ||
    inCidr4(n, '10.0.0.0', 8) ||
    inCidr4(n, '100.64.0.0', 10) ||
    inCidr4(n, '127.0.0.0', 8) ||
    inCidr4(n, '169.254.0.0', 16) ||
    inCidr4(n, '172.16.0.0', 12) ||
    inCidr4(n, '192.0.0.0', 24) ||
    inCidr4(n, '192.0.2.0', 24) ||
    inCidr4(n, '192.168.0.0', 16) ||
    inCidr4(n, '198.18.0.0', 15) ||
    inCidr4(n, '198.51.100.0', 24) ||
    inCidr4(n, '203.0.113.0', 24) ||
    inCidr4(n, '224.0.0.0', 4) ||
    inCidr4(n, '240.0.0.0', 4)
  );
}

function expandIpv6(ip: string): number[] | null {
  const zoneIdx = ip.indexOf('%');
  const clean = zoneIdx >= 0 ? ip.slice(0, zoneIdx) : ip;

  // Handle IPv4-mapped IPv6 like ::ffff:127.0.0.1
  const lastColon = clean.lastIndexOf(':');
  let working = clean;
  if (lastColon >= 0 && clean.slice(lastColon + 1).includes('.')) {
    const v4 = clean.slice(lastColon + 1);
    if (!net.isIPv4(v4)) return null;
    const p = v4.split('.').map(Number);
    const hi = ((p[0]! << 8) | p[1]!).toString(16);
    const lo = ((p[2]! << 8) | p[3]!).toString(16);
    working = `${clean.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = working.split('::');
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;

  const groups = [
    ...left,
    ...Array<string>(missing).fill('0'),
    ...right,
  ];
  if (groups.length !== 8) return null;

  return groups.map((g) => parseInt(g, 16));
}

export function isDisallowedIpv6(ip: string): boolean {
  if (!net.isIPv6(ip)) return true;
  const hextets = expandIpv6(ip);
  if (!hextets) return true;

  // :: (unspecified) and ::1 (loopback)
  const allZeroPrefix = hextets.slice(0, 7).every((h) => h === 0);
  if (allZeroPrefix && (hextets[7] === 0 || hextets[7] === 1)) {
    return true;
  }

  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  const isV4Mapped =
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0xffff;
  if (isV4Mapped) {
    const v4 = [
      (hextets[6]! >> 8) & 0xff,
      hextets[6]! & 0xff,
      (hextets[7]! >> 8) & 0xff,
      hextets[7]! & 0xff,
    ].join('.');
    return isDisallowedIpv4(v4);
  }

  // fc00::/7 (Unique Local Addresses, incl. AWS IMDSv6 fd00:ec2::254)
  if ((hextets[0]! & 0xfe00) === 0xfc00) return true;

  // fe80::/10 (Link-local)
  if ((hextets[0]! & 0xffc0) === 0xfe80) return true;

  // ff00::/8 (Multicast)
  if ((hextets[0]! & 0xff00) === 0xff00) return true;

  // 2001:db8::/32 (Documentation)
  if (hextets[0] === 0x2001 && hextets[1] === 0x0db8) return true;

  return false;
}

export function isDisallowedIp(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) return isDisallowedIpv4(ip);
  if (family === 6) return isDisallowedIpv6(ip);
  return true;
}

export function isDisallowedHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.$/, '');
  if (!lower) return true;
  if (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower === 'ip6-localhost' ||
    lower === 'ip6-loopback' ||
    lower === 'metadata' ||
    lower === 'metadata.google.internal' ||
    lower.endsWith('.internal') ||
    lower.endsWith('.local') ||
    lower.endsWith('.localdomain')
  ) {
    return true;
  }
  return false;
}

export interface UrlValidationOptions {
  requireHttps: boolean;
  allowPrivateNetworkForTest?: boolean;
}

export function validateWebhookUrlSyntax(
  rawUrl: string,
  options: UrlValidationOptions,
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfValidationError('INVALID_URL', 'Webhook URL is malformed');
  }

  if (parsed.username || parsed.password) {
    throw new SsrfValidationError(
      'EMBEDDED_CREDENTIALS',
      'Webhook URL must not contain embedded credentials',
    );
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new SsrfValidationError(
      'INSECURE_PROTOCOL',
      'Webhook URL must use HTTPS (or HTTP in non-production)',
    );
  }

  if (options.requireHttps && parsed.protocol !== 'https:') {
    throw new SsrfValidationError(
      'INSECURE_PROTOCOL',
      'Webhook URL must use HTTPS in production',
    );
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!options.allowPrivateNetworkForTest) {
    if (net.isIP(host) !== 0) {
      if (isDisallowedIp(host)) {
        throw new SsrfValidationError(
          'DISALLOWED_IP',
          'Webhook destination IP address is not allowed',
        );
      }
    } else if (isDisallowedHostname(host)) {
      throw new SsrfValidationError(
        'DISALLOWED_HOST',
        'Webhook destination hostname is not allowed',
      );
    }
  }

  return parsed;
}

export async function resolveAndValidateWebhookTarget(
  rawUrl: string,
  options: UrlValidationOptions,
  dnsLookup: DnsLookupAllFn = defaultDnsLookup,
): Promise<{ url: URL; addresses: DnsLookupRecord[] }> {
  const url = validateWebhookUrlSyntax(rawUrl, options);
  const host = url.hostname.replace(/^\[|\]$/g, '');

  if (net.isIP(host) !== 0) {
    const family = (net.isIP(host) === 6 ? 6 : 4) as 4 | 6;
    if (!options.allowPrivateNetworkForTest && isDisallowedIp(host)) {
      throw new SsrfValidationError(
        'DISALLOWED_IP',
        'Webhook destination IP address is not allowed',
      );
    }
    return { url, addresses: [{ address: host, family }] };
  }

  let records: DnsLookupRecord[];
  try {
    records = await dnsLookup(host);
  } catch {
    throw new SsrfValidationError(
      'DNS_RESOLUTION_FAILED',
      'Unable to resolve webhook destination hostname',
    );
  }

  if (!records || records.length === 0) {
    throw new SsrfValidationError(
      'DNS_RESOLUTION_FAILED',
      'Webhook destination hostname resolved to no addresses',
    );
  }

  if (!options.allowPrivateNetworkForTest) {
    for (const rec of records) {
      if (isDisallowedIp(rec.address)) {
        throw new SsrfValidationError(
          'DISALLOWED_IP',
          'Webhook destination resolved to a disallowed IP address',
        );
      }
    }
  }

  return { url, addresses: records };
}
