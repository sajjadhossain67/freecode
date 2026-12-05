import * as http from 'node:http';
import * as https from 'node:https';
import * as dns from 'node:dns';
import * as net from 'node:net';
import { URL } from 'node:url';
import { ProviderErrorCode, TransportPolicy } from '../types';

export class TransportError extends Error {
  public readonly code: ProviderErrorCode;
  public readonly statusCode?: number;
  public readonly host?: string;
  public readonly retryable: boolean;

  constructor(
    code: ProviderErrorCode,
    message: string,
    opts?: { statusCode?: number; host?: string; retryable?: boolean }
  ) {
    super(message);
    this.name = 'TransportError';
    this.code = code;
    this.statusCode = opts?.statusCode;
    this.host = opts?.host;
    this.retryable = opts?.retryable ?? false;
  }
}

/**
 * Checks whether an IP address string is a loopback address (127.0.0.0/8 or ::1 or ::ffff:127.x.x.x).
 */
export function isLoopbackIp(ip: string): boolean {
  const cleaned = ip.replace(/^\[|\]$/g, '').toLowerCase();
  if (cleaned === '::1' || cleaned === '0:0:0:0:0:0:0:1') {
    return true;
  }
  if (cleaned.startsWith('::ffff:')) {
    return isLoopbackIp(cleaned.slice('::ffff:'.length));
  }
  if (net.isIPv4(cleaned)) {
    const firstOctet = Number(cleaned.split('.')[0]);
    return firstOctet === 127;
  }
  return false;
}

/**
 * Checks whether an IP address is RFC1918 / RFC4193 / link-local private LAN.
 */
export function isPrivateLanIp(ip: string): boolean {
  const cleaned = ip.replace(/^\[|\]$/g, '').toLowerCase();
  if (isLoopbackIp(cleaned)) {
    return false;
  }
  if (cleaned.startsWith('::ffff:')) {
    return isPrivateLanIp(cleaned.slice('::ffff:'.length));
  }
  if (net.isIPv4(cleaned)) {
    const parts = cleaned.split('.').map(Number);
    if (parts[0] === 10) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    return false;
  }
  if (net.isIPv6(cleaned)) {
    return cleaned.startsWith('fc') || cleaned.startsWith('fd') || cleaned.startsWith('fe80:');
  }
  return false;
}

export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (lower === 'localhost' || lower.endsWith('.localhost')) {
    return true;
  }
  if (net.isIP(lower)) {
    return isLoopbackIp(lower);
  }
  return false;
}

/**
 * Normalizes a base URL and appends an endpoint path without duplicating version segments
 * (e.g., prevents `/v1/v1/chat/completions` or `/api/api/chat`).
 */
export function joinEndpointUrl(baseUrl: string, endpointPath: string): string {
  const trimmed = baseUrl.trim();
  if (!trimmed) {
    throw new TransportError('invalid_response', 'Base URL cannot be empty.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new TransportError('invalid_response', `Invalid base URL: "${trimmed}".`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TransportError(
      'invalid_response',
      `Unsupported URL protocol "${parsed.protocol}". Only http: and https: are supported.`
    );
  }

  const baseSegments = parsed.pathname.split('/').filter(Boolean);
  const pathParts = endpointPath.split('?');
  const rawPath = pathParts[0];
  const query = pathParts.length > 1 ? pathParts.slice(1).join('?') : '';
  const appendSegments = rawPath.split('/').filter(Boolean);

  // Deduplicate overlapping suffix/prefix segments (e.g. base ends with /v1 and path starts with /v1)
  let overlap = 0;
  const maxOverlap = Math.min(baseSegments.length, appendSegments.length);
  for (let len = maxOverlap; len > 0; len--) {
    let matches = true;
    for (let i = 0; i < len; i++) {
      if (baseSegments[baseSegments.length - len + i].toLowerCase() !== appendSegments[i].toLowerCase()) {
        matches = false;
        break;
      }
    }
    if (matches) {
      overlap = len;
      break;
    }
  }

  const combined = [...baseSegments, ...appendSegments.slice(overlap)];
  parsed.pathname = '/' + combined.join('/');
  if (query) {
    const existingSearch = parsed.search ? parsed.search.slice(1) + '&' : '';
    parsed.search = '?' + existingSearch + query;
  }
  return parsed.toString();
}

export function formatDestinationHost(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return u.host;
  } catch {
    return rawUrl;
  }
}

export interface ValidatedTarget {
  url: URL;
  resolvedAddress: string;
  family: 4 | 6;
  isLoopback: boolean;
  isLan: boolean;
}

/**
 * Validates destination URL against the transport policy (enforced in the extension host).
 * In local-only mode:
 * - Only loopback addresses are allowed.
 * - Hostnames are resolved via DNS and EVERY returned IP must be loopback.
 * - Returns the verified IP so the HTTP client connects directly to that IP, preventing DNS rebinding or proxy forwarding.
 */
export async function validateDestination(
  rawUrl: string,
  policy: TransportPolicy,
  profileAllowLan?: boolean
): Promise<ValidatedTarget> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new TransportError('invalid_response', `Invalid request URL: ${rawUrl}`);
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new TransportError(
      'local_only_blocked',
      `Blocked unsupported protocol "${url.protocol}" for ${url.host}.`,
      { host: url.host }
    );
  }

  const rawHost = url.hostname.replace(/^\[|\]$/g, '');
  let addresses: Array<{ address: string; family: number }>;

  if (net.isIP(rawHost)) {
    addresses = [{ address: rawHost, family: net.isIPv6(rawHost) ? 6 : 4 }];
  } else {
    if (policy.localOnly && !isLoopbackHostname(rawHost)) {
      throw new TransportError(
        'local_only_blocked',
        `Local-only mode blocked request to "${url.host}". Only loopback hosts (127.0.0.1, localhost, ::1) are allowed while Local-Only mode is enabled.`,
        { host: url.host }
      );
    }
    try {
      const lookedUp = await dns.promises.lookup(rawHost, { all: true, verbatim: true });
      addresses = lookedUp;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new TransportError(
        'connection_refused',
        `Could not resolve host "${url.host}": ${msg}`,
        { host: url.host, retryable: true }
      );
    }
  }

  if (addresses.length === 0) {
    throw new TransportError(
      'connection_refused',
      `Host "${url.host}" resolved to no addresses.`,
      { host: url.host }
    );
  }

  const allLoopback = addresses.every((a) => isLoopbackIp(a.address));
  const anyLan = addresses.some((a) => isPrivateLanIp(a.address));

  if (policy.localOnly && !allLoopback) {
    throw new TransportError(
      'local_only_blocked',
      `Local-only mode blocked request to "${url.host}" (resolved to non-loopback address ${addresses[0].address}). Disable Local-Only mode to allow remote or LAN endpoints.`,
      { host: url.host }
    );
  }

  if (!allLoopback && anyLan && !policy.allowLanServers && !profileAllowLan) {
    throw new TransportError(
      'local_only_blocked',
      `Request to private LAN host "${url.host}" requires explicit LAN server permission. Enable "Allow LAN servers" in profile or settings.`,
      { host: url.host }
    );
  }

  const primary = addresses[0];
  return {
    url,
    resolvedAddress: primary.address,
    family: primary.family === 6 ? 6 : 4,
    isLoopback: allLoopback,
    isLan: !allLoopback && anyLan,
  };
}

export interface HttpRequestOptions {
  url: string;
  method: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  policy: TransportPolicy;
  profileAllowLan?: boolean;
  maxRedirects?: number;
}

export interface HttpStreamResponse {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  stream: http.IncomingMessage;
  finalUrl: string;
  host: string;
}

/**
 * Performs a direct HTTP/HTTPS request using Node's native http/https modules.
 * - Ignores HTTP_PROXY/HTTPS_PROXY environment variables so proxies cannot silently forward traffic.
 * - Enforces TransportPolicy on the initial URL AND on every HTTP 3xx redirect before following it.
 * - Supports AbortSignal cancellation and idle/request timeouts.
 */
export async function requestStream(opts: HttpRequestOptions): Promise<HttpStreamResponse> {
  const maxRedirects = opts.maxRedirects ?? 3;
  let currentUrl = opts.url;

  for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount++) {
    if (opts.signal?.aborted) {
      throw new TransportError('cancelled', 'Request was cancelled.', {
        host: formatDestinationHost(currentUrl),
      });
    }

    const validated = await validateDestination(currentUrl, opts.policy, opts.profileAllowLan);
    const response = await executeSingleRequest(validated, {
      method: opts.method,
      headers: opts.headers ?? {},
      body: opts.body,
      timeoutMs: opts.timeoutMs ?? 0,
      signal: opts.signal,
    });

    const status = response.statusCode ?? 0;
    const location = response.headers.location;
    if ([301, 302, 303, 307, 308].includes(status) && location) {
      // Drain/destroy redirect body immediately
      response.resume();
      const nextUrl = new URL(location, validated.url).toString();
      // Validate redirect target BEFORE following (blocks loopback -> external redirect in local-only mode)
      await validateDestination(nextUrl, opts.policy, opts.profileAllowLan);
      if (redirectCount >= maxRedirects) {
        throw new TransportError(
          'invalid_response',
          `Too many redirects (>${maxRedirects}) from ${validated.url.host}.`,
          { host: validated.url.host }
        );
      }
      currentUrl = nextUrl;
      continue;
    }

    return {
      statusCode: status,
      headers: response.headers,
      stream: response,
      finalUrl: validated.url.toString(),
      host: validated.url.host,
    };
  }

  throw new TransportError('invalid_response', 'Redirect loop exceeded maximum redirects.');
}

function executeSingleRequest(
  target: ValidatedTarget,
  opts: {
    method: 'GET' | 'POST';
    headers: Record<string, string>;
    body?: string;
    timeoutMs: number;
    signal?: AbortSignal;
  }
): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const isHttps = target.url.protocol === 'https:';
    const mod = isHttps ? https : http;
    const headers: Record<string, string> = {
      ...opts.headers,
      Host: target.url.host,
    };
    const bodyBuffer = opts.body !== undefined ? Buffer.from(opts.body, 'utf8') : undefined;
    if (bodyBuffer !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
      headers['Content-Length'] = String(bodyBuffer.byteLength);
    }

    // Use custom lookup pinned to the already-validated IP to prevent DNS rebinding and bypass system proxies.
    const pinnedLookup = ((
      _hostname: string,
      options: dns.LookupOptions | ((err: NodeJS.ErrnoException | null, address: string, family: number) => void),
      cb?: (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void
    ) => {
      if (typeof options === 'function') {
        options(null, target.resolvedAddress, target.family);
        return;
      }
      if (!cb) return;
      if (options && typeof options === 'object' && options.all) {
        cb(null, [{ address: target.resolvedAddress, family: target.family }]);
      } else {
        cb(null, target.resolvedAddress, target.family);
      }
    }) as http.RequestOptions['lookup'];

    const reqOptions: https.RequestOptions = {
      protocol: target.url.protocol,
      hostname: target.url.hostname.replace(/^\[|\]$/g, ''),
      port: target.url.port ? Number(target.url.port) : isHttps ? 443 : 80,
      path: `${target.url.pathname}${target.url.search}`,
      method: opts.method,
      headers,
      agent: false, // Direct connection, never reuses proxy-configured globalAgent
      lookup: pinnedLookup,
      ...(isHttps ? { servername: net.isIP(target.url.hostname) ? undefined : target.url.hostname } : {}),
    };

    let settled = false;
    const finish = (fn: () => void) => {
      if (!settled) {
        settled = true;
        cleanup();
        fn();
      }
    };

    const req = mod.request(reqOptions, (res) => {
      if (opts.timeoutMs <= 0) {
        res.socket?.setTimeout(0);
        res.socket?.setKeepAlive(true, 15_000);
      }
      finish(() => resolve(res));
    });

    if (opts.timeoutMs <= 0) {
      req.setTimeout(0);
      req.on('socket', (sock) => {
        sock.setTimeout(0);
        sock.setKeepAlive(true, 15_000);
      });
    }

    const onAbort = () => {
      req.destroy(new Error('Request aborted'));
      finish(() =>
        reject(
          new TransportError('cancelled', 'Request cancelled by user.', {
            host: target.url.host,
          })
        )
      );
    };

    const timer =
      opts.timeoutMs > 0
        ? setTimeout(() => {
            req.destroy(new Error('Request timed out'));
            finish(() =>
              reject(
                new TransportError(
                  'timeout',
                  `Request to ${target.url.host} timed out after ${opts.timeoutMs} ms. For local models with large prompts, set Request Timeout to 0 (unlimited) in Providers → Capabilities.`,
                  { host: target.url.host, retryable: true }
                )
              )
            );
          }, opts.timeoutMs)
        : undefined;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (opts.signal) {
        opts.signal.removeEventListener('abort', onAbort);
      }
    };

    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
        return;
      }
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    req.on('error', (err: NodeJS.ErrnoException) => {
      if (opts.signal?.aborted) {
        finish(() =>
          reject(
            new TransportError('cancelled', 'Request cancelled by user.', {
              host: target.url.host,
            })
          )
        );
        return;
      }
      const code = err.code ?? '';
      if (code === 'ECONNREFUSED' || code === 'EHOSTUNREACH' || code === 'ENOTFOUND' || code === 'ECONNRESET') {
        finish(() =>
          reject(
            new TransportError(
              'connection_refused',
              `Could not connect to ${target.url.host} (${code}): ${err.message}`,
              { host: target.url.host, retryable: true }
            )
          )
        );
        return;
      }
      if (code === 'ETIMEDOUT') {
        finish(() =>
          reject(
            new TransportError('timeout', `Connection to ${target.url.host} timed out.`, {
              host: target.url.host,
              retryable: true,
            })
          )
        );
        return;
      }
      finish(() =>
        reject(
          new TransportError('unknown', `Network error talking to ${target.url.host}: ${err.message}`, {
            host: target.url.host,
          })
        )
      );
    });

    if (bodyBuffer) {
      req.write(bodyBuffer);
    }
    req.end();
  });
}

export async function readFullBody(stream: http.IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total <= maxBytes) {
      chunks.push(buf);
    }
  }
  return Buffer.concat(chunks).toString('utf8');
}
