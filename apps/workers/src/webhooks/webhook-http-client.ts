import http from 'node:http';
import https from 'node:https';
import type { LookupAddress } from 'node:dns';
import {
  resolveAndValidateWebhookTarget,
  SsrfValidationError,
  type DnsLookupAllFn,
} from '@tallipay/shared';

export interface WebhookHttpRequestOptions {
  url: string;
  body: string;
  headers: Record<string, string>;
  connectTimeoutMs: number;
  requestTimeoutMs: number;
  maxResponseBytes: number;
  allowInsecureHttp: boolean;
  allowPrivateNetworkForTest?: boolean;
  dnsLookup?: DnsLookupAllFn;
  ca?: string | Buffer;
}

export interface WebhookHttpResponse {
  statusCode: number;
  body: string;
  latencyMs: number;
}

export class WebhookHttpError extends Error {
  constructor(
    public readonly kind:
      | 'SSRF_BLOCKED'
      | 'DNS_FAILED'
      | 'CONNECT_TIMEOUT'
      | 'REQUEST_TIMEOUT'
      | 'REDIRECT_BLOCKED'
      | 'RESPONSE_TOO_LARGE'
      | 'NETWORK_ERROR',
    message: string,
    public readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'WebhookHttpError';
  }
}

export function sanitizeWebhookText(input: string, maxLen = 500): string {
  return input
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/whsec_[a-zA-Z0-9]+/g, 'whsec_[REDACTED]')
    .slice(0, maxLen);
}

/**
 * Performs an SSRF-hardened HTTP/HTTPS POST request:
 * - Resolves DNS once and validates every IP against private/loopback/metadata CIDRs
 * - Pins the validated IP in a per-request Agent lookup (prevents DNS rebinding while
 *   preserving TLS SNI & certificate hostname verification)
 * - Disables proxy inheritance and HTTP redirects
 * - Enforces connect timeout, total request timeout, and response byte limit
 */
export async function deliverPinnedWebhookHttp(
  opts: WebhookHttpRequestOptions,
): Promise<WebhookHttpResponse> {
  const startMs = Date.now();

  let targetUrl: URL;
  let pinnedIp: { address: string; family: 4 | 6 };
  try {
    const resolved = await resolveAndValidateWebhookTarget(
      opts.url,
      {
        requireHttps: !opts.allowInsecureHttp,
        allowPrivateNetworkForTest: opts.allowPrivateNetworkForTest,
      },
      opts.dnsLookup,
    );
    targetUrl = resolved.url;
    pinnedIp = resolved.addresses[0]!;
  } catch (err) {
    if (err instanceof SsrfValidationError) {
      if (err.code === 'DNS_RESOLUTION_FAILED') {
        throw new WebhookHttpError('DNS_FAILED', err.message, true);
      }
      throw new WebhookHttpError('SSRF_BLOCKED', err.message, false);
    }
    throw err;
  }

  const isHttps = targetUrl.protocol === 'https:';
  const pinnedLookup = (
    _hostname: string,
    lookupOpts: unknown,
    cb?: (
      err: NodeJS.ErrnoException | null,
      address: string | LookupAddress[],
      family?: number,
    ) => void,
  ) => {
    const callback =
      typeof lookupOpts === 'function'
        ? (lookupOpts as NonNullable<typeof cb>)
        : cb!;
    const wantsAll =
      typeof lookupOpts === 'object' &&
      lookupOpts !== null &&
      'all' in lookupOpts &&
      Boolean((lookupOpts as { all?: boolean }).all);
    if (wantsAll) {
      callback(null, [{ address: pinnedIp.address, family: pinnedIp.family }]);
    } else {
      callback(null, pinnedIp.address, pinnedIp.family);
    }
  };

  const agent = isHttps
    ? new https.Agent({
        keepAlive: false,
        lookup: pinnedLookup as never,
        ...(opts.ca ? { ca: opts.ca } : {}),
      })
    : new http.Agent({ keepAlive: false, lookup: pinnedLookup as never });

  try {
    return await new Promise<WebhookHttpResponse>((resolve, reject) => {
      let settled = false;
      const fail = (err: WebhookHttpError) => {
        if (settled) return;
        settled = true;
        clearTimeout(totalTimer);
        if (connectTimer) clearTimeout(connectTimer);
        req.destroy();
        reject(err);
      };

      const totalTimer = setTimeout(() => {
        fail(
          new WebhookHttpError(
            'REQUEST_TIMEOUT',
            `Webhook request timed out after ${opts.requestTimeoutMs}ms`,
            true,
          ),
        );
      }, opts.requestTimeoutMs);

      let connectTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(
        () => {
          fail(
            new WebhookHttpError(
              'CONNECT_TIMEOUT',
              `Webhook TCP connect timed out after ${opts.connectTimeoutMs}ms`,
              true,
            ),
          );
        },
        opts.connectTimeoutMs,
      );

      const transport = isHttps ? https : http;
      const req = transport.request(
        {
          protocol: targetUrl.protocol,
          hostname: targetUrl.hostname.replace(/^\[|\]$/g, ''),
          port: targetUrl.port
            ? Number(targetUrl.port)
            : isHttps
              ? 443
              : 80,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: 'POST',
          agent,
          headers: {
            ...opts.headers,
            'Content-Length': String(Buffer.byteLength(opts.body, 'utf8')),
          },
        },
        (res) => {
          if (connectTimer) {
            clearTimeout(connectTimer);
            connectTimer = undefined;
          }

          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400) {
            res.resume();
            fail(
              new WebhookHttpError(
                'REDIRECT_BLOCKED',
                `Webhook endpoint returned redirect HTTP ${status} which is disallowed`,
                false,
              ),
            );
            return;
          }

          const chunks: Buffer[] = [];
          let totalBytes = 0;

          res.on('data', (chunk: Buffer) => {
            totalBytes += chunk.length;
            if (totalBytes > opts.maxResponseBytes) {
              res.destroy();
              fail(
                new WebhookHttpError(
                  'RESPONSE_TOO_LARGE',
                  `Webhook response exceeded ${opts.maxResponseBytes} bytes`,
                  false,
                ),
              );
              return;
            }
            chunks.push(chunk);
          });

          res.on('end', () => {
            if (settled) return;
            settled = true;
            clearTimeout(totalTimer);
            const rawResp = Buffer.concat(chunks).toString('utf8');
            resolve({
              statusCode: status,
              body: sanitizeWebhookText(rawResp),
              latencyMs: Date.now() - startMs,
            });
          });

          res.on('error', (err) => {
            fail(
              new WebhookHttpError(
                'NETWORK_ERROR',
                sanitizeWebhookText(err.message),
                true,
              ),
            );
          });
        },
      );

      req.on('socket', (socket) => {
        socket.on('connect', () => {
          if (connectTimer) {
            clearTimeout(connectTimer);
            connectTimer = undefined;
          }
        });
      });

      req.on('error', (err) => {
        fail(
          new WebhookHttpError(
            'NETWORK_ERROR',
            sanitizeWebhookText(err.message),
            true,
          ),
        );
      });

      req.write(opts.body, 'utf8');
      req.end();
    });
  } finally {
    agent.destroy();
  }
}
