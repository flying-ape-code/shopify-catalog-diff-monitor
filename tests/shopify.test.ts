import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    normalizeStoreUrl,
    isPrivateAddress,
    assertPublicHost,
    fetchStoreCatalog,
    snapshotKeyForStore,
    UnsafeUrlError,
} from '../src/shopify.js';

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

function product(id: number, extra: Record<string, unknown> = {}) {
    return {
        id,
        handle: `item-${id}`,
        title: `Item ${id}`,
        vendor: 'Vendor',
        product_type: 'Type',
        variants: [
            { id: id * 10 + 1, sku: `S${id}`, title: 'Default', price: '19.9', compare_at_price: null, available: true },
        ],
        ...extra,
    };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

test('normalizeStoreUrl handles bare domains, homepages, product URLs', () => {
    assert.deepEqual(normalizeStoreUrl('allbirds.com'), { origin: 'https://allbirds.com', host: 'allbirds.com' });
    assert.deepEqual(normalizeStoreUrl('https://WWW.Allbirds.com/'), { origin: 'https://www.allbirds.com', host: 'www.allbirds.com' });
    assert.deepEqual(normalizeStoreUrl('https://shop.example.com/products/foo?x=1'), { origin: 'https://shop.example.com', host: 'shop.example.com' });
    assert.equal(normalizeStoreUrl('cool-store.myshopify.com').host, 'cool-store.myshopify.com');
    assert.throws(() => normalizeStoreUrl('ftp://example.com'), UnsafeUrlError);
    assert.throws(() => normalizeStoreUrl('file:///etc/passwd'), UnsafeUrlError);
});

test('SSRF: private, loopback, link-local and reserved addresses are detected', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '0.0.0.0', '100.64.0.1', '::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1']) {
        assert.equal(isPrivateAddress(ip), true, ip);
    }
    for (const ip of ['8.8.8.8', '93.184.216.34', '2606:4700:4700::1111']) {
        assert.equal(isPrivateAddress(ip), false, ip);
    }
});

test('SSRF: fetchStoreCatalog blocks localhost, private IPs and hosts resolving privately without fetching', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
        calls++;
        return jsonResponse({ products: [] });
    }) as typeof fetch;
    for (const url of ['http://localhost:3000', 'http://127.0.0.1', 'http://192.168.0.10', 'http://[::1]/', 'http://169.254.169.254/latest', 'http://metadata.internal', 'ftp://example.com']) {
        const r = await fetchStoreCatalog(url, { fetchImpl, lookupImpl: publicLookup, sleepImpl: async () => {} });
        assert.equal(r.status, 'error', url);
        assert.match(r.message ?? '', /Blocked|Only http/);
    }
    const dnsPrivate = await fetchStoreCatalog('https://evil.example.com', {
        fetchImpl,
        lookupImpl: async () => [{ address: '10.0.0.5', family: 4 }],
        sleepImpl: async () => {},
    });
    assert.equal(dnsPrivate.status, 'error');
    assert.match(dnsPrivate.message ?? '', /private/);
    assert.equal(calls, 0);
    await assert.rejects(() => assertPublicHost('localhost', publicLookup), UnsafeUrlError);
});

test('pagination: follows pages until a short page and normalizes products', async () => {
    const pages: Record<string, unknown[]> = {
        '1': Array.from({ length: 250 }, (_, i) => product(i + 1)),
        '2': Array.from({ length: 250 }, (_, i) => product(i + 251)),
        '3': [product(501), product(502)],
    };
    const requested: string[] = [];
    const sleeps: number[] = [];
    const fetchImpl = (async (url: string | URL) => {
        const u = new URL(String(url));
        requested.push(u.pathname + u.search);
        return jsonResponse({ products: pages[u.searchParams.get('page') ?? '1'] ?? [] });
    }) as typeof fetch;
    const r = await fetchStoreCatalog('example-shop.com', { fetchImpl, lookupImpl: publicLookup, sleepImpl: async (ms) => { sleeps.push(ms); }, requestDelayMs: 350 });
    assert.equal(r.status, 'ok');
    assert.equal(r.snapshot?.productCount, 502);
    assert.equal(r.snapshot?.truncated, false);
    assert.deepEqual(requested, [
        '/products.json?limit=250&page=1',
        '/products.json?limit=250&page=2',
        '/products.json?limit=250&page=3',
    ]);
    assert.deepEqual(sleeps, [350, 350]);
    const first = r.snapshot!.products[0];
    assert.equal(first.productId, '1');
    assert.equal(first.url, 'https://example-shop.com/products/item-1');
    assert.equal(first.variants[0].price, '19.90');
    assert.equal(first.variants[0].available, true);
});

test('pagination stops at maxProductsPerStore and marks truncated', async () => {
    let calls = 0;
    const fetchImpl = (async (url: string | URL) => {
        calls++;
        const page = Number(new URL(String(url)).searchParams.get('page'));
        return jsonResponse({ products: Array.from({ length: 250 }, (_, i) => product((page - 1) * 250 + i + 1)) });
    }) as typeof fetch;
    const r = await fetchStoreCatalog('https://big.example.com', { fetchImpl, lookupImpl: publicLookup, sleepImpl: async () => {}, maxProductsPerStore: 300 });
    assert.equal(r.status, 'ok');
    assert.equal(r.snapshot?.productCount, 300);
    assert.equal(r.snapshot?.truncated, true);
    assert.equal(calls, 2);
});

test('429 is retried with backoff and then succeeds', async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const fetchImpl = (async () => {
        calls++;
        if (calls <= 2) return new Response('local_rate_limited', { status: 429 });
        return jsonResponse({ products: [product(1)] });
    }) as typeof fetch;
    const r = await fetchStoreCatalog('https://shop.example.com', { fetchImpl, lookupImpl: publicLookup, sleepImpl: async (ms) => { sleeps.push(ms); }, randomImpl: () => 0 });
    assert.equal(r.status, 'ok');
    assert.equal(calls, 3);
    assert.deepEqual(sleeps, [1000, 2000]);
});

test('persistent 429 returns rate_limited after 3 retries; 503 returns error', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
        calls++;
        return new Response('rate limited', { status: 429 });
    }) as typeof fetch;
    const r = await fetchStoreCatalog('https://shop.example.com', { fetchImpl, lookupImpl: publicLookup, sleepImpl: async () => {} });
    assert.equal(r.status, 'rate_limited');
    assert.equal(calls, 4);

    const r5 = await fetchStoreCatalog('https://shop.example.com', { fetchImpl: (async () => new Response('x', { status: 503 })) as typeof fetch, lookupImpl: publicLookup, sleepImpl: async () => {} });
    assert.equal(r5.status, 'error');
    assert.equal(r5.httpStatus, 503);
});

test('non-Shopify responses return not_shopify', async () => {
    const html = await fetchStoreCatalog('https://example.com', { fetchImpl: (async () => new Response('<html></html>', { status: 200 })) as typeof fetch, lookupImpl: publicLookup });
    assert.equal(html.status, 'not_shopify');
    const nf = await fetchStoreCatalog('https://example.com', { fetchImpl: (async () => new Response('nope', { status: 404 })) as typeof fetch, lookupImpl: publicLookup });
    assert.equal(nf.status, 'not_shopify');
    const pw = await fetchStoreCatalog('https://example.com', {
        fetchImpl: (async () => new Response(null, { status: 302, headers: { location: '/password' } })) as typeof fetch,
        lookupImpl: publicLookup,
    });
    assert.equal(pw.status, 'not_shopify');
});

test('redirect to another public host is followed; redirect to private host is blocked', async () => {
    const fetchImpl = (async (url: string | URL) => {
        const u = new URL(String(url));
        if (u.hostname === 'example.com') return new Response(null, { status: 301, headers: { location: 'https://www.example.com/products.json?limit=250&page=1' } });
        return jsonResponse({ products: [product(7)] });
    }) as typeof fetch;
    const r = await fetchStoreCatalog('https://example.com', { fetchImpl, lookupImpl: publicLookup });
    assert.equal(r.status, 'ok');
    assert.equal(r.store, 'example.com');
    assert.equal(r.finalHost, 'www.example.com');
    assert.equal(r.snapshot?.products[0].url, 'https://www.example.com/products/item-7');

    const bad = await fetchStoreCatalog('https://example.com', {
        fetchImpl: (async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/products.json' } })) as typeof fetch,
        lookupImpl: publicLookup,
    });
    assert.equal(bad.status, 'error');
    assert.match(bad.message ?? '', /Blocked/);
});

test('network failure mid-pagination does not return a partial snapshot', async () => {
    const fetchImpl = (async (url: string | URL) => {
        const page = Number(new URL(String(url)).searchParams.get('page'));
        if (page === 1) return jsonResponse({ products: Array.from({ length: 250 }, (_, i) => product(i + 1)) });
        throw new TypeError('fetch failed');
    }) as typeof fetch;
    const r = await fetchStoreCatalog('https://shop.example.com', { fetchImpl, lookupImpl: publicLookup, sleepImpl: async () => {} });
    assert.equal(r.status, 'error');
    assert.equal(r.snapshot, undefined);
});

test('snapshotKeyForStore produces valid key-value store keys', () => {
    assert.equal(snapshotKeyForStore('WWW.Allbirds.com'), 'www.allbirds.com');
    assert.match(snapshotKeyForStore('[::1]'), /^[a-zA-Z0-9\-_.'()]+$/);
});
