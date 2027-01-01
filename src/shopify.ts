/**
 * Shopify public catalog fetcher.
 *
 * Reads the public /products.json endpoint of a Shopify storefront, paginates politely,
 * and normalizes products and variants into a compact deterministic snapshot.
 * Every store returns a structured status; one failing store never throws out of fetchStoreCatalog().
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export type StoreFetchStatus = 'ok' | 'rate_limited' | 'not_shopify' | 'error';

export interface SnapshotVariant {
    id: string;
    sku: string | null;
    title: string | null;
    /** Decimal string as returned by Shopify, e.g. "110.00". */
    price: string | null;
    compareAtPrice: string | null;
    available: boolean;
}

export interface SnapshotProduct {
    productId: string;
    handle: string;
    title: string;
    vendor: string | null;
    productType: string | null;
    url: string;
    variants: SnapshotVariant[];
}

export interface StoreSnapshot {
    schemaVersion: 1;
    store: string;
    capturedAt: string;
    productCount: number;
    variantCount: number;
    /** True when maxProductsPerStore cut the catalog short. */
    truncated: boolean;
    products: SnapshotProduct[];
}

export interface StoreFetchResult {
    status: StoreFetchStatus;
    /** Normalized hostname (lowercase) of the input URL; stable key even if the store redirects to another domain. */
    store: string;
    /** Hostname that finally served /products.json (after redirects). */
    finalHost?: string;
    input: string;
    httpStatus?: number;
    message?: string;
    pagesFetched: number;
    snapshot?: StoreSnapshot;
}

export interface FetchOptions {
    maxProductsPerStore?: number;
    requestDelayMs?: number;
    timeoutMs?: number;
    maxRetries?: number;
    userAgent?: string;
    /** Injectable for tests. */
    fetchImpl?: typeof fetch;
    lookupImpl?: (hostname: string) => Promise<{ address: string; family: number }[]>;
    sleepImpl?: (ms: number) => Promise<void>;
    randomImpl?: () => number;
    now?: () => Date;
}

export const DEFAULT_MAX_PRODUCTS = 1000;
export const MAX_MAX_PRODUCTS = 10000;
export const DEFAULT_REQUEST_DELAY_MS = 350;
export const DEFAULT_TIMEOUT_MS = 12000;
export const DEFAULT_MAX_RETRIES = 3;
export const PAGE_SIZE = 250;
export const DEFAULT_USER_AGENT =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export class UnsafeUrlError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'UnsafeUrlError';
    }
}

export function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Parse user input (bare domain, homepage, product URL, with or without scheme) into a normalized origin. */
export function normalizeStoreUrl(input: string): { origin: string; host: string } {
    if (typeof input !== 'string' || input.trim() === '') {
        throw new UnsafeUrlError('Empty store URL');
    }
    let raw = input.trim();
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
        raw = `https://${raw}`;
    }
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        throw new UnsafeUrlError(`Invalid URL: ${input}`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new UnsafeUrlError(`Only http and https URLs are allowed (got ${url.protocol})`);
    }
    if (url.username || url.password) {
        throw new UnsafeUrlError('URLs with embedded credentials are not allowed');
    }
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    if (!host) throw new UnsafeUrlError('URL has no host');
    return { origin: `${url.protocol}//${url.host}`, host };
}

function ipv4ToInt(ip: string): number | null {
    const parts = ip.split('.');
    if (parts.length !== 4) return null;
    let n = 0;
    for (const p of parts) {
        if (!/^\d{1,3}$/.test(p)) return null;
        const v = Number(p);
        if (v > 255) return null;
        n = n * 256 + v;
    }
    return n;
}

function inCidr4(ip: number, base: string, bits: number): boolean {
    const b = ipv4ToInt(base)!;
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return ((ip & mask) >>> 0) === ((b & mask) >>> 0);
}

const BLOCKED_V4: [string, number][] = [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.0.2.0', 24],
    ['192.168.0.0', 16],
    ['198.51.100.0', 24],
    ['203.0.113.0', 24],
    ['224.0.0.0', 4],
    ['240.0.0.0', 4],
];

/**
 * 198.18.0.0/15 is reserved for network-device benchmarking (RFC 2544). It is not routable on the
 * public internet, but some DNS proxies (fake-IP resolvers) hand out addresses in this range for
 * ordinary public hostnames. It is therefore blocked only when a URL names the IP literally,
 * not when a public hostname resolves to it.
 */
export function isBenchmarkAddress(address: string): boolean {
    const bare = address.replace(/^\[|\]$/g, '');
    if (isIP(bare) !== 4) return false;
    return inCidr4(ipv4ToInt(bare)!, '198.18.0.0', 15);
}

/** True if an IP address is loopback, private, link-local, multicast, reserved or otherwise non-public. */
export function isPrivateAddress(address: string): boolean {
    let addr = address.toLowerCase().replace(/^\[|\]$/g, '');
    const zone = addr.indexOf('%');
    if (zone !== -1) addr = addr.slice(0, zone);
    const fam = isIP(addr);
    if (fam === 4) {
        const n = ipv4ToInt(addr)!;
        return BLOCKED_V4.some(([base, bits]) => inCidr4(n, base, bits));
    }
    if (fam === 6) {
        // IPv4-mapped / IPv4-compatible IPv6
        const mapped = addr.match(/^::(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/);
        if (mapped) return isPrivateAddress(mapped[1]);
        const hexMapped = addr.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
        if (hexMapped) {
            const hi = parseInt(hexMapped[1], 16);
            const lo = parseInt(hexMapped[2], 16);
            return isPrivateAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
        }
        if (addr === '::' || addr === '::1') return true;
        const first = parseInt(addr.split(':')[0] || '0', 16);
        if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
        if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link local
        if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
        if (addr.startsWith('2001:db8')) return true; // documentation
        if (addr.startsWith('64:ff9b:')) return true; // NAT64 local-use
        return false;
    }
    return true; // not an IP -> treat as unsafe
}

const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.localdomain', '.lan', '.home', '.corp', '.arpa'];

/** Throws UnsafeUrlError if the host is not a public internet host. Resolves DNS and checks every address. */
export async function assertPublicHost(
    host: string,
    lookupImpl: FetchOptions['lookupImpl'] = async (h) => dnsLookup(h, { all: true }),
): Promise<void> {
    const bare = host.replace(/^\[|\]$/g, '').toLowerCase();
    if (bare === 'localhost' || BLOCKED_HOST_SUFFIXES.some((s) => bare.endsWith(s))) {
        throw new UnsafeUrlError(`Blocked non-public host: ${host}`);
    }
    if (isIP(bare)) {
        if (isPrivateAddress(bare) || isBenchmarkAddress(bare)) {
            throw new UnsafeUrlError(`Blocked private or reserved IP address: ${host}`);
        }
        return;
    }
    if (!bare.includes('.')) {
        throw new UnsafeUrlError(`Blocked single-label host: ${host}`);
    }
    let addresses: { address: string; family: number }[];
    try {
        addresses = await lookupImpl(bare);
    } catch (err) {
        throw new Error(`DNS lookup failed for ${host}: ${(err as Error).message}`);
    }
    if (!addresses.length) throw new Error(`DNS lookup returned no addresses for ${host}`);
    for (const a of addresses) {
        if (isPrivateAddress(a.address)) {
            throw new UnsafeUrlError(`Host ${host} resolves to a private or reserved address (${a.address})`);
        }
    }
}

function toDecimalString(value: unknown): string | null {
    if (value === null || value === undefined || value === '') return null;
    const n = typeof value === 'number' ? value : Number(String(value).trim());
    if (!Number.isFinite(n)) return null;
    return n.toFixed(2);
}

function str(value: unknown): string | null {
    if (value === null || value === undefined) return null;
    const s = String(value);
    return s === '' ? null : s;
}

/** Normalize one raw /products.json product. Returns null if it has no id. */
export function normalizeProduct(raw: any, origin: string): SnapshotProduct | null {
    if (!raw || raw.id === undefined || raw.id === null) return null;
    const handle = String(raw.handle ?? '');
    const variants: SnapshotVariant[] = Array.isArray(raw.variants)
        ? raw.variants
              .filter((v: any) => v && v.id !== undefined && v.id !== null)
              .map((v: any) => ({
                  id: String(v.id),
                  sku: str(v.sku),
                  title: str(v.title),
                  price: toDecimalString(v.price),
                  compareAtPrice: toDecimalString(v.compare_at_price),
                  available: v.available === true,
              }))
        : [];
    variants.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return {
        productId: String(raw.id),
        handle,
        title: String(raw.title ?? ''),
        vendor: str(raw.vendor),
        productType: str(raw.product_type),
        url: `${origin}/products/${handle}`,
        variants,
    };
}

interface PageResponse {
    kind: 'json' | 'rate_limited' | 'not_shopify' | 'error' | 'redirect';
    status?: number;
    body?: any;
    location?: string;
    message?: string;
}

async function fetchPage(
    url: string,
    opts: Required<Pick<FetchOptions, 'timeoutMs' | 'maxRetries' | 'userAgent'>> & FetchOptions,
): Promise<PageResponse> {
    const fetchImpl = opts.fetchImpl ?? fetch;
    const sleepImpl = opts.sleepImpl ?? sleep;
    const random = opts.randomImpl ?? Math.random;
    let attempt = 0;
    for (;;) {
        let res: Response;
        try {
            res = await fetchImpl(url, {
                method: 'GET',
                redirect: 'manual',
                signal: AbortSignal.timeout(opts.timeoutMs),
                headers: {
                    'User-Agent': opts.userAgent,
                    Accept: 'application/json,text/plain;q=0.9,*/*;q=0.8',
                    'Accept-Language': 'en-US,en;q=0.9',
                },
            });
        } catch (err) {
            const e = err as Error;
            if (attempt < opts.maxRetries) {
                await sleepImpl(backoffMs(attempt, null, random));
                attempt++;
                continue;
            }
            const reason = e.name === 'TimeoutError' || e.name === 'AbortError' ? `timed out after ${opts.timeoutMs} ms` : e.message;
            return { kind: 'error', message: `Request failed: ${reason}` };
        }

        if (res.status >= 300 && res.status < 400) {
            return { kind: 'redirect', status: res.status, location: res.headers.get('location') ?? undefined };
        }
        if (res.status === 429 || res.status >= 500) {
            if (attempt < opts.maxRetries) {
                const retryAfter = parseRetryAfter(res.headers.get('retry-after'));
                await sleepImpl(backoffMs(attempt, retryAfter, random));
                attempt++;
                continue;
            }
            if (res.status === 429) {
                return { kind: 'rate_limited', status: 429, message: `HTTP 429 after ${opts.maxRetries} retries` };
            }
            return { kind: 'error', status: res.status, message: `HTTP ${res.status} after ${opts.maxRetries} retries` };
        }
        if (res.status === 401 || res.status === 402 || res.status === 403 || res.status === 404 || res.status === 410) {
            return { kind: 'not_shopify', status: res.status, message: `HTTP ${res.status} from /products.json` };
        }
        if (!res.ok) {
            return { kind: 'error', status: res.status, message: `Unexpected HTTP ${res.status}` };
        }
        const text = await res.text();
        let body: any;
        try {
            body = JSON.parse(text);
        } catch {
            return { kind: 'not_shopify', status: res.status, message: 'Response is not JSON (storefront may be password protected or not Shopify)' };
        }
        if (!body || !Array.isArray(body.products)) {
            return { kind: 'not_shopify', status: res.status, message: 'JSON response has no "products" array' };
        }
        return { kind: 'json', status: res.status, body };
    }
}

export function backoffMs(attempt: number, retryAfterMs: number | null, random: () => number = Math.random): number {
    const base = Math.min(30000, 1000 * 2 ** attempt);
    const jitter = Math.floor(random() * 500);
    const wait = base + jitter;
    if (retryAfterMs !== null) return Math.min(60000, Math.max(wait, retryAfterMs));
    return wait;
}

function parseRetryAfter(value: string | null): number | null {
    if (!value) return null;
    const secs = Number(value);
    if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
    const date = Date.parse(value);
    if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
    return null;
}

/**
 * Fetch and normalize a store catalog. Never throws: failures are returned as a status.
 */
export async function fetchStoreCatalog(input: string, options: FetchOptions = {}): Promise<StoreFetchResult> {
    const maxProducts = Math.min(MAX_MAX_PRODUCTS, Math.max(1, Math.floor(options.maxProductsPerStore ?? DEFAULT_MAX_PRODUCTS)));
    const delay = Math.max(0, options.requestDelayMs ?? DEFAULT_REQUEST_DELAY_MS);
    const pageOpts = {
        ...options,
        timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxRetries: options.maxRetries ?? DEFAULT_MAX_RETRIES,
        userAgent: options.userAgent ?? DEFAULT_USER_AGENT,
    };
    const sleepImpl = options.sleepImpl ?? sleep;
    const now = options.now ?? (() => new Date());

    let origin: string;
    let host: string;
    try {
        ({ origin, host } = normalizeStoreUrl(input));
    } catch (err) {
        return { status: 'error', store: String(input).trim().toLowerCase(), input, message: (err as Error).message, pagesFetched: 0 };
    }
    const requestedHost = host;

    const products = new Map<string, SnapshotProduct>();
    let pagesFetched = 0;
    let truncated = false;
    let page = 1;
    let redirects = 0;

    for (;;) {
        try {
            await assertPublicHost(new URL(origin).hostname, options.lookupImpl);
        } catch (err) {
            return { status: 'error', store: requestedHost, input, message: (err as Error).message, pagesFetched };
        }
        if (pagesFetched > 0 && delay > 0) {
            await sleepImpl(delay);
        }
        const pageUrl = `${origin}/products.json?limit=${PAGE_SIZE}&page=${page}`;
        const res = await fetchPage(pageUrl, pageOpts);

        if (res.kind === 'redirect') {
            if (!res.location || redirects >= 5) {
                return { status: 'error', store: requestedHost, input, httpStatus: res.status, message: 'Too many redirects or redirect without Location', pagesFetched };
            }
            let next: URL;
            try {
                next = new URL(res.location, pageUrl);
            } catch {
                return { status: 'error', store: requestedHost, input, httpStatus: res.status, message: 'Invalid redirect Location', pagesFetched };
            }
            if (next.protocol !== 'http:' && next.protocol !== 'https:') {
                return { status: 'error', store: requestedHost, input, httpStatus: res.status, message: `Redirect to non-http(s) URL blocked`, pagesFetched };
            }
            // Password-protected storefronts redirect to /password.
            if (/\/password\/?$/.test(next.pathname)) {
                return { status: 'not_shopify', store: requestedHost, input, httpStatus: res.status, message: 'Storefront is password protected', pagesFetched };
            }
            redirects++;
            origin = `${next.protocol}//${next.host}`;
            continue; // retry same page on the new origin
        }

        pagesFetched++;
        if (res.kind !== 'json') {
            // A failure on page 1 classifies the store; a failure mid-pagination is reported too,
            // and no partial snapshot is returned so the stored baseline is never corrupted.
            return {
                status: res.kind as StoreFetchStatus,
                store: requestedHost,
                input,
                httpStatus: res.status,
                message: page > 1 ? `${res.message} (on page ${page})` : res.message,
                pagesFetched,
            };
        }

        const batch: any[] = res.body.products;
        for (const raw of batch) {
            const p = normalizeProduct(raw, origin);
            if (!p) continue;
            if (products.has(p.productId)) continue;
            if (products.size >= maxProducts) {
                truncated = true;
                break;
            }
            products.set(p.productId, p);
        }
        if (truncated) break;
        if (batch.length < PAGE_SIZE) break;
        if (products.size >= maxProducts) {
            // Exactly at the cap and the last page was full: there may be more products.
            truncated = true;
            break;
        }
        page++;
    }

    const list = [...products.values()].sort((a, b) => (a.productId < b.productId ? -1 : a.productId > b.productId ? 1 : 0));
    const finalHost = new URL(origin).hostname.toLowerCase();
    const snapshot: StoreSnapshot = {
        schemaVersion: 1,
        store: requestedHost,
        capturedAt: now().toISOString(),
        productCount: list.length,
        variantCount: list.reduce((n, p) => n + p.variants.length, 0),
        truncated,
        products: list,
    };
    return { status: 'ok', store: requestedHost, finalHost, input, httpStatus: 200, pagesFetched, snapshot };
}

/** Key-Value Store key for a store hostname. Allowed key chars: a-zA-Z0-9!-_.'() */
export function snapshotKeyForStore(host: string): string {
    const key = host
        .toLowerCase()
        .replace(/[^a-z0-9\-_.'()]/g, '_')
        .slice(0, 250);
    return key || 'unknown-store';
}
