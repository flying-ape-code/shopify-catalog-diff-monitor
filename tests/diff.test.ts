import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffSnapshots } from '../src/diff.js';
import type { SnapshotProduct, SnapshotVariant, StoreSnapshot } from '../src/shopify.js';

function v(id: string, price: string, compareAtPrice: string | null, available: boolean): SnapshotVariant {
    return { id, sku: `SKU-${id}`, title: `Variant ${id}`, price, compareAtPrice, available };
}
function p(id: string, variants: SnapshotVariant[]): SnapshotProduct {
    return { productId: id, handle: `p-${id}`, title: `Product ${id}`, vendor: 'Acme', productType: 'Shoes', url: `https://shop.example.com/products/p-${id}`, variants };
}
function snap(products: SnapshotProduct[], truncated = false): StoreSnapshot {
    return { schemaVersion: 1, store: 'shop.example.com', capturedAt: '2026-12-31T00:00:00.000Z', productCount: products.length, variantCount: products.reduce((n, x) => n + x.variants.length, 0), truncated, products };
}

test('new_product', () => {
    const prev = snap([p('1', [v('11', '10.00', null, true)])]);
    const curr = snap([p('1', [v('11', '10.00', null, true)]), p('2', [v('21', '20.00', null, true)])]);
    const d = diffSnapshots(prev, curr);
    assert.equal(d.length, 1);
    assert.equal(d[0].eventType, 'new_product');
    assert.equal(d[0].productId, '2');
    assert.equal(d[0].newPrice, '20.00');
});

test('removed_product', () => {
    const prev = snap([p('1', [v('11', '10.00', null, true)]), p('2', [v('21', '20.00', null, true)])]);
    const curr = snap([p('1', [v('11', '10.00', null, true)])]);
    const d = diffSnapshots(prev, curr);
    assert.equal(d.length, 1);
    assert.equal(d[0].eventType, 'removed_product');
    assert.equal(d[0].productId, '2');
});

test('price_changed includes delta and pct', () => {
    const prev = snap([p('1', [v('11', '100.00', null, true)])]);
    const curr = snap([p('1', [v('11', '80.00', null, true)])]);
    const d = diffSnapshots(prev, curr);
    assert.equal(d.length, 1);
    assert.equal(d[0].eventType, 'price_changed');
    assert.equal(d[0].oldPrice, '100.00');
    assert.equal(d[0].newPrice, '80.00');
    assert.equal(d[0].priceDelta, -20);
    assert.equal(d[0].priceDeltaPct, -20);
    assert.equal(d[0].variantId, '11');
});

test('compare_at_price_changed: sale started, ended, updated', () => {
    const started = diffSnapshots(snap([p('1', [v('11', '80.00', null, true)])]), snap([p('1', [v('11', '80.00', '100.00', true)])]));
    assert.equal(started[0].eventType, 'compare_at_price_changed');
    assert.equal(started[0].compareAtChange, 'sale_started');
    const ended = diffSnapshots(snap([p('1', [v('11', '80.00', '100.00', true)])]), snap([p('1', [v('11', '80.00', null, true)])]));
    assert.equal(ended[0].compareAtChange, 'sale_ended');
    const updated = diffSnapshots(snap([p('1', [v('11', '80.00', '100.00', true)])]), snap([p('1', [v('11', '80.00', '120.00', true)])]));
    assert.equal(updated[0].compareAtChange, 'sale_updated');
});

test('back_in_stock and out_of_stock', () => {
    const back = diffSnapshots(snap([p('1', [v('11', '10.00', null, false)])]), snap([p('1', [v('11', '10.00', null, true)])]));
    assert.equal(back[0].eventType, 'back_in_stock');
    assert.equal(back[0].oldAvailable, false);
    assert.equal(back[0].newAvailable, true);
    const out = diffSnapshots(snap([p('1', [v('11', '10.00', null, true)])]), snap([p('1', [v('11', '10.00', null, false)])]));
    assert.equal(out[0].eventType, 'out_of_stock');
});

test('identical snapshots produce no events', () => {
    const s = snap([p('1', [v('11', '10.00', '12.00', true)])]);
    assert.deepEqual(diffSnapshots(s, s), []);
});

test('eventTypes filter: price_drop only', () => {
    const prev = snap([p('1', [v('11', '100.00', null, true), v('12', '50.00', null, true)])]);
    const curr = snap([p('1', [v('11', '90.00', null, true), v('12', '60.00', null, false)]), p('2', [v('21', '5.00', null, true)])]);
    const all = diffSnapshots(prev, curr);
    assert.equal(all.length, 4);
    const drops = diffSnapshots(prev, curr, { eventTypes: ['price_drop'] });
    assert.equal(drops.length, 1);
    assert.equal(drops[0].variantId, '11');
    const stock = diffSnapshots(prev, curr, { eventTypes: ['back_in_stock', 'out_of_stock'] });
    assert.deepEqual(stock.map((e) => e.eventType), ['out_of_stock']);
    const empty = diffSnapshots(prev, curr, { eventTypes: [] });
    assert.equal(empty.length, 4);
});

test('truncated snapshots suppress new/removed but keep variant changes', () => {
    const prev = snap([p('1', [v('11', '10.00', null, true)]), p('3', [v('31', '1.00', null, true)])], true);
    const curr = snap([p('1', [v('11', '9.00', null, true)]), p('2', [v('21', '2.00', null, true)])], false);
    const d = diffSnapshots(prev, curr);
    assert.deepEqual(d.map((e) => e.eventType), ['price_changed']);
});

test('output is deterministic regardless of input order', () => {
    const prev = snap([p('2', [v('22', '5.00', null, true)]), p('1', [v('12', '1.00', null, true), v('11', '1.00', null, true)])]);
    const curr = snap([p('1', [v('11', '2.00', null, false), v('12', '3.00', null, true)]), p('2', [v('22', '5.00', null, true)])]);
    const a = diffSnapshots(prev, curr);
    const prevR = snap([...prev.products].reverse().map((x) => ({ ...x, variants: [...x.variants].reverse() })));
    const b = diffSnapshots(prevR, curr);
    assert.deepEqual(a, b);
    assert.deepEqual(a.map((e) => `${e.variantId}:${e.eventType}`), ['11:price_changed', '11:out_of_stock', '12:price_changed']);
});
