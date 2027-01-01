/**
 * Pure deterministic catalog diff.
 */
import type { SnapshotProduct, SnapshotVariant, StoreSnapshot } from './shopify.js';

export const DIFF_EVENT_TYPES = [
    'new_product',
    'removed_product',
    'price_changed',
    'compare_at_price_changed',
    'back_in_stock',
    'out_of_stock',
] as const;

export type DiffEventType = (typeof DIFF_EVENT_TYPES)[number];

/** Filter aliases accepted in the eventTypes input. */
export const EVENT_TYPE_ALIASES = ['price_drop', 'price_increase'] as const;
export type EventTypeFilter = DiffEventType | (typeof EVENT_TYPE_ALIASES)[number];

export type CompareAtChange = 'sale_started' | 'sale_ended' | 'sale_updated';

export interface ChangeRecord {
    eventType: DiffEventType;
    store: string;
    productId: string;
    handle: string;
    title: string;
    vendor: string | null;
    productType: string | null;
    url: string;
    variantId: string | null;
    variantTitle: string | null;
    sku: string | null;
    oldPrice?: string | null;
    newPrice?: string | null;
    priceDelta?: number | null;
    priceDeltaPct?: number | null;
    oldCompareAtPrice?: string | null;
    newCompareAtPrice?: string | null;
    compareAtChange?: CompareAtChange;
    oldAvailable?: boolean;
    newAvailable?: boolean;
    /** Present on new_product / removed_product: variant summary at detection time. */
    variants?: SnapshotVariant[];
    detectedAt: string;
}

export interface DiffOptions {
    eventTypes?: string[] | null;
    detectedAt?: string;
}

function num(v: string | null | undefined): number | null {
    if (v === null || v === undefined) return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

function round(n: number, digits: number): number {
    const f = 10 ** digits;
    return Math.round((n + Number.EPSILON) * f) / f;
}

function samePrice(a: string | null, b: string | null): boolean {
    const na = num(a);
    const nb = num(b);
    if (na === null || nb === null) return na === nb;
    return Math.abs(na - nb) < 0.000001;
}

function base(store: string, p: SnapshotProduct, detectedAt: string) {
    return {
        store,
        productId: p.productId,
        handle: p.handle,
        title: p.title,
        vendor: p.vendor,
        productType: p.productType,
        url: p.url,
        detectedAt,
    };
}

function variantFields(v: SnapshotVariant) {
    return { variantId: v.id, variantTitle: v.title, sku: v.sku };
}

const NO_VARIANT = { variantId: null, variantTitle: null, sku: null };

/**
 * Compare previous vs current snapshot of one store.
 * Output order is deterministic: by productId, then product-level events, then variantId.
 */
export function diffSnapshots(previous: StoreSnapshot, current: StoreSnapshot, options: DiffOptions = {}): ChangeRecord[] {
    const store = current.store || previous.store;
    const detectedAt = options.detectedAt ?? current.capturedAt ?? new Date().toISOString();
    const prevMap = new Map(previous.products.map((p) => [p.productId, p]));
    const currMap = new Map(current.products.map((p) => [p.productId, p]));
    const ids = [...new Set([...prevMap.keys(), ...currMap.keys()])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const out: ChangeRecord[] = [];

    // If either snapshot was cut off by maxProductsPerStore, products outside the captured
    // window would look new or removed. Suppress those two event types in that case.
    const windowed = Boolean(previous.truncated || current.truncated);

    for (const id of ids) {
        const prev = prevMap.get(id);
        const curr = currMap.get(id);
        if (!prev && curr) {
            if (windowed) continue;
            out.push({
                eventType: 'new_product',
                ...base(store, curr, detectedAt),
                ...NO_VARIANT,
                newPrice: minPrice(curr),
                variants: curr.variants,
            });
            continue;
        }
        if (prev && !curr) {
            if (windowed) continue;
            out.push({
                eventType: 'removed_product',
                ...base(store, prev, detectedAt),
                ...NO_VARIANT,
                oldPrice: minPrice(prev),
                variants: prev.variants,
            });
            continue;
        }
        if (!prev || !curr) continue;

        const prevVars = new Map(prev.variants.map((v) => [v.id, v]));
        const currVars = new Map(curr.variants.map((v) => [v.id, v]));
        const vids = [...new Set([...prevVars.keys(), ...currVars.keys()])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        for (const vid of vids) {
            const pv = prevVars.get(vid);
            const cv = currVars.get(vid);
            // Variants added to or removed from an existing product are not separate event types.
            if (!pv || !cv) continue;
            const b = { ...base(store, curr, detectedAt), ...variantFields(cv) };

            if (!samePrice(pv.price, cv.price)) {
                const oldN = num(pv.price);
                const newN = num(cv.price);
                const delta = oldN !== null && newN !== null ? round(newN - oldN, 2) : null;
                const pct = delta !== null && oldN !== null && oldN !== 0 ? round((delta / oldN) * 100, 2) : null;
                out.push({
                    eventType: 'price_changed',
                    ...b,
                    oldPrice: pv.price,
                    newPrice: cv.price,
                    priceDelta: delta,
                    priceDeltaPct: pct,
                });
            }

            if (!samePrice(pv.compareAtPrice, cv.compareAtPrice)) {
                const oldC = num(pv.compareAtPrice);
                const newC = num(cv.compareAtPrice);
                const price = num(cv.price);
                const wasSale = oldC !== null && num(pv.price) !== null && oldC > (num(pv.price) as number);
                const isSale = newC !== null && price !== null && newC > price;
                let compareAtChange: CompareAtChange;
                if (!wasSale && isSale) compareAtChange = 'sale_started';
                else if (wasSale && !isSale) compareAtChange = 'sale_ended';
                else compareAtChange = 'sale_updated';
                out.push({
                    eventType: 'compare_at_price_changed',
                    ...b,
                    oldCompareAtPrice: pv.compareAtPrice,
                    newCompareAtPrice: cv.compareAtPrice,
                    compareAtChange,
                    newPrice: cv.price,
                });
            }

            if (pv.available !== cv.available) {
                out.push({
                    eventType: cv.available ? 'back_in_stock' : 'out_of_stock',
                    ...b,
                    oldAvailable: pv.available,
                    newAvailable: cv.available,
                    newPrice: cv.price,
                });
            }
        }
    }
    return filterEvents(out, options.eventTypes);
}

function minPrice(p: SnapshotProduct): string | null {
    const prices = p.variants.map((v) => num(v.price)).filter((n): n is number => n !== null);
    if (!prices.length) return null;
    return Math.min(...prices).toFixed(2);
}

export function normalizeEventTypeFilter(eventTypes?: string[] | null): Set<EventTypeFilter> | null {
    if (!eventTypes || eventTypes.length === 0) return null;
    const allowed = new Set<string>([...DIFF_EVENT_TYPES, ...EVENT_TYPE_ALIASES]);
    const set = new Set<EventTypeFilter>();
    for (const t of eventTypes) {
        const k = String(t).trim().toLowerCase();
        if (k === 'all' || k === '') return null;
        if (allowed.has(k)) set.add(k as EventTypeFilter);
    }
    return set.size ? set : null;
}

export function filterEvents(events: ChangeRecord[], eventTypes?: string[] | null): ChangeRecord[] {
    const filter = normalizeEventTypeFilter(eventTypes);
    if (!filter) return events;
    return events.filter((e) => {
        if (filter.has(e.eventType)) return true;
        if (e.eventType === 'price_changed') {
            const d = e.priceDelta ?? 0;
            if (filter.has('price_drop') && d < 0) return true;
            if (filter.has('price_increase') && d > 0) return true;
        }
        return false;
    });
}
