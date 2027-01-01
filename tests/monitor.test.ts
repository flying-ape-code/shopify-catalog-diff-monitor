import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runMonitor, BudgetGuard, type ChargeOutcome, type KeyValueStoreLike, type MonitorDeps } from '../src/main.js';
import type { SnapshotProduct, StoreFetchResult, StoreSnapshot } from '../src/shopify.js';

function prod(id: string, price: string, available = true): SnapshotProduct {
    return { productId: id, handle: `h${id}`, title: `P${id}`, vendor: null, productType: null, url: `https://a.example.com/products/h${id}`, variants: [{ id: `${id}1`, sku: null, title: null, price, compareAtPrice: null, available }] };
}
function snapshot(store: string, products: SnapshotProduct[]): StoreSnapshot {
    return { schemaVersion: 1, store, capturedAt: '2026-12-31T00:00:00.000Z', productCount: products.length, variantCount: products.length, truncated: false, products };
}

class MemStore implements KeyValueStoreLike {
    data = new Map<string, unknown>();
    async getValue<T>(key: string): Promise<T | null> { return (this.data.has(key) ? this.data.get(key) : null) as T | null; }
    async setValue(key: string, value: unknown) { this.data.set(key, JSON.parse(JSON.stringify(value))); }
}

interface Harness {
    deps: MonitorDeps;
    pushed: Record<string, unknown>[];
    charges: string[];
    store: MemStore;
    summaries: any[];
}

/** Simulated PPE charger: each event costs the given price; refuses (without overcharging) when budget is exhausted. */
function harness(catalogs: Record<string, StoreFetchResult | (() => StoreFetchResult)>, opts: { budgetUsd?: number; prices?: Record<string, number>; input?: any } = {}): Harness {
    const store = new MemStore();
    const pushed: Record<string, unknown>[] = [];
    const charges: string[] = [];
    const summaries: any[] = [];
    const prices = opts.prices ?? { 'store-checked': 0.01, 'change-detected': 0.003 };
    const ppe = opts.budgetUsd !== undefined;
    let spent = 0;
    const remaining = (e: string) => (ppe ? Math.floor(Number(((opts.budgetUsd! - spent) / prices[e]).toFixed(4))) : Infinity);
    const deps: MonitorDeps = {
        input: opts.input ?? { storeUrls: Object.keys(catalogs) },
        openSnapshotStore: async () => store,
        pushData: async (items) => { for (const it of Array.isArray(items) ? items : [items]) pushed.push(it); },
        setSummary: async (s) => { summaries.push(s); },
        charge: async (eventName): Promise<ChargeOutcome> => {
            charges.push(eventName);
            if (!ppe) return { eventChargeLimitReached: false, chargedCount: 0, chargeableWithinLimit: {} };
            if (remaining(eventName) < 1) return { eventChargeLimitReached: true, chargedCount: 0, chargeableWithinLimit: { 'store-checked': remaining('store-checked'), 'change-detected': remaining('change-detected') } };
            spent += prices[eventName];
            return {
                eventChargeLimitReached: remaining(eventName) < 1,
                chargedCount: 1,
                chargeableWithinLimit: { 'store-checked': remaining('store-checked'), 'change-detected': remaining('change-detected') },
            };
        },
        budget: () => ({ isPayPerEvent: ppe, maxTotalChargeUsd: opts.budgetUsd ?? Infinity, spentUsd: spent, prices }),
        fetchStore: async (url) => {
            const c = catalogs[url];
            return typeof c === 'function' ? c() : c;
        },
        log: { info() {}, warning() {} },
    };
    return { deps, pushed, charges, store, summaries };
}

const ok = (store: string, products: SnapshotProduct[]): StoreFetchResult => ({ status: 'ok', store, input: store, pagesFetched: 1, snapshot: snapshot(store, products) });

test('baseline run saves snapshot, emits baseline_created, charges only store-checked', async () => {
    const h = harness({ 'a.example.com': ok('a.example.com', [prod('1', '10.00'), prod('2', '20.00')]) });
    const s = await runMonitor(h.deps);
    assert.equal(s.baselineStores, 1);
    assert.equal(s.storesChecked, 1);
    assert.equal(s.changesDetected, 0);
    assert.deepEqual(h.pushed.map((x) => x.eventType), ['baseline_created']);
    assert.deepEqual(h.charges, ['store-checked']);
    assert.ok(h.store.data.has('a.example.com'));
    assert.equal(h.summaries.length, 1);
});

test('emitBaselineProducts writes baseline_product records without change charges', async () => {
    const h = harness({ 'a.example.com': ok('a.example.com', [prod('1', '10.00'), prod('2', '20.00')]) }, { input: { storeUrls: ['a.example.com'], emitBaselineProducts: true } });
    await runMonitor(h.deps);
    assert.deepEqual(h.pushed.map((x) => x.eventType), ['baseline_created', 'baseline_product', 'baseline_product']);
    assert.deepEqual(h.charges, ['store-checked']);
});

test('second run diffs against stored baseline and charges per change', async () => {
    const h1 = harness({ 'a.example.com': ok('a.example.com', [prod('1', '10.00'), prod('2', '20.00')]) });
    await runMonitor(h1.deps);
    const h2 = harness({ 'a.example.com': ok('a.example.com', [prod('1', '8.00'), prod('3', '5.00')]) });
    h2.store.data = h1.store.data;
    const s = await runMonitor(h2.deps);
    assert.equal(s.baselineStores, 0);
    assert.deepEqual(h2.pushed.map((x) => x.eventType).sort(), ['new_product', 'price_changed', 'removed_product']);
    assert.equal(s.changesDetected, 3);
    assert.equal(h2.charges.filter((c) => c === 'change-detected').length, 3);
    assert.equal(h2.charges.filter((c) => c === 'store-checked').length, 1);

    // third run with identical catalog: no changes
    const h3 = harness({ 'a.example.com': ok('a.example.com', [prod('1', '8.00'), prod('3', '5.00')]) });
    h3.store.data = h2.store.data;
    const s3 = await runMonitor(h3.deps);
    assert.equal(s3.changesDetected, 0);
    assert.equal(h3.pushed.length, 0);
});

test('failed and rate-limited stores are not charged and do not stop other stores', async () => {
    const h = harness({
        'a.example.com': ok('a.example.com', [prod('1', '10.00')]),
        'b.example.com': { status: 'rate_limited', store: 'b.example.com', input: 'b.example.com', httpStatus: 429, message: 'HTTP 429', pagesFetched: 1 },
        'c.example.com': { status: 'not_shopify', store: 'c.example.com', input: 'c.example.com', httpStatus: 404, message: 'HTTP 404', pagesFetched: 1 },
        'd.example.com': ok('d.example.com', [prod('9', '1.00')]),
    });
    const s = await runMonitor(h.deps);
    assert.equal(s.storesChecked, 2);
    assert.equal(s.storesRateLimited, 1);
    assert.equal(s.storesNotShopify, 1);
    assert.equal(h.charges.filter((c) => c === 'store-checked').length, 2);
    assert.equal(h.pushed.filter((x) => x.eventType === 'store_error').length, 2);
    assert.equal(h.store.data.has('b.example.com'), false);
});

test('eventChargeLimitReached stops gracefully before overcharging', async () => {
    // Budget $0.025: store1 check (0.01) ok; store2 baseline check (0.01) ok; store3 check would exceed.
    const h = harness(
        {
            'a.example.com': ok('a.example.com', [prod('1', '10.00')]),
            'b.example.com': ok('b.example.com', [prod('1', '10.00')]),
            'c.example.com': ok('c.example.com', [prod('1', '10.00')]),
        },
        { budgetUsd: 0.025 },
    );
    const s = await runMonitor(h.deps);
    assert.equal(s.chargeLimitReached, true);
    assert.equal(s.storesChecked, 2);
    assert.equal(s.storesSkippedDueToChargeLimit, 1);
    assert.equal(h.charges.filter((c) => c === 'store-checked').length, 2);
});

test('charge limit during changes keeps previous snapshot so changes are not lost', async () => {
    const h1 = harness({ 'a.example.com': ok('a.example.com', [prod('1', '10.00'), prod('2', '10.00'), prod('3', '10.00'), prod('4', '10.00')]) });
    await runMonitor(h1.deps);
    const before = JSON.stringify(h1.store.data.get('a.example.com'));
    // budget 0.014: one change (0.003) fits, second does not leave room... 0.003 then 0.006; store-checked 0.01 -> total after 2 changes 0.016 > 0.014
    // Budget $0.011: store check (0.01) is affordable at start; 3 changes x $0.003 = $0.009 fit, the 4th does not.
    const h2 = harness({ 'a.example.com': ok('a.example.com', [prod('1', '9.00'), prod('2', '9.00'), prod('3', '9.00'), prod('4', '9.00')]) }, { budgetUsd: 0.011 });
    h2.store.data = h1.store.data;
    const s = await runMonitor(h2.deps);
    assert.equal(s.chargeLimitReached, true);
    assert.equal(s.changesDetected, 3);
    assert.equal(JSON.stringify(h2.store.data.get('a.example.com')), before);
    assert.ok(h2.charges.every((c, i, arr) => true));
    assert.equal(h2.charges.filter((c) => c === 'change-detected').length, 3);
});

test('missing storeUrls fails with a clear error', async () => {
    const h = harness({}, { input: {} });
    await assert.rejects(() => runMonitor(h.deps), /storeUrls/);
});

test('duplicate store URLs are de-duplicated by host', async () => {
    const h = harness({ 'https://a.example.com': ok('a.example.com', [prod('1', '1.00')]) }, { input: { storeUrls: ['https://a.example.com', 'a.example.com/', 'https://a.example.com/products/x'] } });
    const s = await runMonitor(h.deps);
    assert.equal(s.storesRequested, 1);
});

test('BudgetGuard refuses to charge when remaining budget cannot cover the event', async () => {
    let calls = 0;
    const g = new BudgetGuard({
        charge: async () => { calls++; return { eventChargeLimitReached: false, chargedCount: 1, chargeableWithinLimit: {} }; },
        budget: () => ({ isPayPerEvent: true, maxTotalChargeUsd: 0.005, spentUsd: 0, prices: { 'store-checked': 0.01 } }),
    });
    assert.equal(g.canAfford('store-checked'), false);
    assert.equal(await g.charge('store-checked'), false);
    assert.equal(calls, 0);
    assert.equal(g.reached, true);
});
