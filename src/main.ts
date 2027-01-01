/**
 * Shopify Catalog, Price & Stock Change Monitor — Apify Actor entry point.
 */
import { Actor, log } from 'apify';
import {
    fetchStoreCatalog,
    normalizeStoreUrl,
    snapshotKeyForStore,
    MAX_MAX_PRODUCTS,
    DEFAULT_MAX_PRODUCTS,
    DEFAULT_REQUEST_DELAY_MS,
    type StoreSnapshot,
    type FetchOptions,
    type StoreFetchResult,
} from './shopify.js';
import { diffSnapshots, DIFF_EVENT_TYPES, EVENT_TYPE_ALIASES, type ChangeRecord } from './diff.js';

export const EVENT_STORE_CHECKED = 'store-checked';
export const EVENT_CHANGE_DETECTED = 'change-detected';
export const DEFAULT_SNAPSHOT_STORE = 'shopify-catalog-snapshots';

export interface ActorInput {
    storeUrls?: (string | { url?: string })[];
    maxProductsPerStore?: number;
    requestDelayMs?: number;
    eventTypes?: string[];
    snapshotStoreName?: string;
    emitBaselineProducts?: boolean;
    resetSnapshots?: boolean;
}

export interface ChargeOutcome {
    eventChargeLimitReached: boolean;
    chargedCount: number;
    chargeableWithinLimit: Record<string, number>;
}

export interface KeyValueStoreLike {
    getValue<T>(key: string): Promise<T | null>;
    setValue(key: string, value: unknown): Promise<void>;
}

export interface MonitorDeps {
    input: ActorInput | null;
    openSnapshotStore(name: string): Promise<KeyValueStoreLike>;
    pushData(items: Record<string, unknown> | Record<string, unknown>[]): Promise<unknown>;
    setSummary(summary: RunSummary): Promise<void>;
    charge(eventName: string): Promise<ChargeOutcome>;
    /** Remaining budget info before any charge, if the runtime exposes it. */
    budget?(): { isPayPerEvent: boolean; maxTotalChargeUsd: number; spentUsd: number; prices: Record<string, number> } | null;
    fetchStore?(input: string, options: FetchOptions): Promise<StoreFetchResult>;
    now?: () => Date;
    log?: { info(msg: string): void; warning(msg: string): void };
}

export interface RunSummary {
    startedAt: string;
    finishedAt: string;
    storesRequested: number;
    storesChecked: number;
    storesRateLimited: number;
    storesNotShopify: number;
    storesFailed: number;
    baselineStores: number;
    changesDetected: number;
    changesByType: Record<string, number>;
    chargedEvents: Record<string, number>;
    chargeLimitReached: boolean;
    storesSkippedDueToChargeLimit: number;
    stores: {
        store: string;
        status: string;
        products?: number;
        variants?: number;
        truncated?: boolean;
        baseline?: boolean;
        changes?: number;
        message?: string;
    }[];
    snapshotStoreName: string;
}

/** Tracks PPE budget so we never call charge() when it would exceed the user's max spend. */
export class BudgetGuard {
    private limitReached = false;
    private last: ChargeOutcome | null = null;
    readonly charged: Record<string, number> = {};

    constructor(private deps: Pick<MonitorDeps, 'charge' | 'budget'>) {}

    get reached(): boolean {
        return this.limitReached;
    }

    /** Can one more unit of this event be charged without exceeding the limit? */
    canAfford(eventName: string): boolean {
        if (this.last) {
            const n = this.last.chargeableWithinLimit?.[eventName];
            return n === undefined ? true : n >= 1;
        }
        const b = this.deps.budget?.();
        if (!b || !b.isPayPerEvent) return true;
        const price = b.prices[eventName];
        if (!price) return true;
        return b.maxTotalChargeUsd - b.spentUsd + 1e-9 >= price;
    }

    async charge(eventName: string): Promise<boolean> {
        if (!this.canAfford(eventName)) {
            this.limitReached = true;
            return false;
        }
        const res = await this.deps.charge(eventName);
        this.last = res;
        this.charged[eventName] = (this.charged[eventName] ?? 0) + (res.chargedCount ?? 0);
        if (res.eventChargeLimitReached) this.limitReached = true;
        return (res.chargedCount ?? 0) > 0 || !res.eventChargeLimitReached;
    }
}

export function parseStoreUrls(raw: ActorInput['storeUrls']): string[] {
    if (!Array.isArray(raw)) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
        const url = typeof item === 'string' ? item : item && typeof item.url === 'string' ? item.url : '';
        if (!url.trim()) continue;
        let key = url.trim().toLowerCase();
        try {
            key = normalizeStoreUrl(url).host;
        } catch {
            /* keep raw key; fetcher will report the error */
        }
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(url.trim());
    }
    return out;
}

export function sanitizeSnapshotStoreName(name: unknown): string {
    if (typeof name !== 'string' || !name.trim()) return DEFAULT_SNAPSHOT_STORE;
    const n = name.trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9-]{0,61}[a-zA-Z0-9]$/.test(n) && !/^[a-zA-Z0-9]$/.test(n)) {
        throw new Error(`Invalid snapshotStoreName "${n}". Use 1-63 letters, digits or hyphens.`);
    }
    return n;
}

function clampInt(v: unknown, def: number, min: number, max: number): number {
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
    if (!Number.isFinite(n)) return def;
    return Math.min(max, Math.max(min, Math.floor(n)));
}

export async function runMonitor(deps: MonitorDeps): Promise<RunSummary> {
    const logger = deps.log ?? log;
    const now = deps.now ?? (() => new Date());
    const fetchStore = deps.fetchStore ?? fetchStoreCatalog;
    const input = deps.input ?? {};
    const startedAt = now().toISOString();

    const stores = parseStoreUrls(input.storeUrls);
    if (stores.length === 0) {
        throw new Error('Input "storeUrls" must contain at least one Shopify store URL.');
    }
    const maxProductsPerStore = clampInt(input.maxProductsPerStore, DEFAULT_MAX_PRODUCTS, 1, MAX_MAX_PRODUCTS);
    const requestDelayMs = clampInt(input.requestDelayMs, DEFAULT_REQUEST_DELAY_MS, 0, 60000);
    const snapshotStoreName = sanitizeSnapshotStoreName(input.snapshotStoreName);
    const emitBaselineProducts = input.emitBaselineProducts === true;
    const allowedFilters = new Set<string>([...DIFF_EVENT_TYPES, ...EVENT_TYPE_ALIASES, 'all']);
    const eventTypes = Array.isArray(input.eventTypes)
        ? input.eventTypes.filter((t) => typeof t === 'string' && allowedFilters.has(t.trim().toLowerCase()))
        : [];

    const snapshotStore = await deps.openSnapshotStore(snapshotStoreName);
    const guard = new BudgetGuard(deps);

    const summary: RunSummary = {
        startedAt,
        finishedAt: startedAt,
        storesRequested: stores.length,
        storesChecked: 0,
        storesRateLimited: 0,
        storesNotShopify: 0,
        storesFailed: 0,
        baselineStores: 0,
        changesDetected: 0,
        changesByType: {},
        chargedEvents: {},
        chargeLimitReached: false,
        storesSkippedDueToChargeLimit: 0,
        stores: [],
        snapshotStoreName,
    };

    for (let i = 0; i < stores.length; i++) {
        const url = stores[i];

        // Do not start a store we could not bill for if it succeeds.
        if (!guard.canAfford(EVENT_STORE_CHECKED)) {
            summary.chargeLimitReached = true;
            summary.storesSkippedDueToChargeLimit = stores.length - i;
            logger.warning(`Max charge limit reached; stopping before ${url}. ${stores.length - i} store(s) skipped.`);
            break;
        }

        const result = await fetchStore(url, { maxProductsPerStore, requestDelayMs });
        const detectedAt = now().toISOString();

        if (result.status !== 'ok' || !result.snapshot) {
            if (result.status === 'rate_limited') summary.storesRateLimited++;
            else if (result.status === 'not_shopify') summary.storesNotShopify++;
            else summary.storesFailed++;
            summary.stores.push({ store: result.store, status: result.status, message: result.message });
            await deps.pushData({
                eventType: 'store_error',
                store: result.store,
                input: url,
                status: result.status,
                httpStatus: result.httpStatus ?? null,
                message: result.message ?? null,
                detectedAt,
            });
            logger.warning(`${result.store}: ${result.status} — ${result.message ?? ''}`);
            continue; // never charged
        }

        const current = result.snapshot;
        const key = snapshotKeyForStore(result.store);
        summary.storesChecked++;

        let previous: StoreSnapshot | null = null;
        if (input.resetSnapshots !== true) {
            try {
                previous = await snapshotStore.getValue<StoreSnapshot>(key);
            } catch (err) {
                logger.warning(`Could not read previous snapshot for ${result.store}: ${(err as Error).message}`);
            }
        }
        if (previous && (!Array.isArray(previous.products) || previous.schemaVersion !== 1)) previous = null;

        let stopAfterStore = false;

        if (!previous) {
            await snapshotStore.setValue(key, current);
            summary.baselineStores++;
            await deps.pushData({
                eventType: 'baseline_created',
                store: result.store,
                finalHost: result.finalHost ?? result.store,
                productCount: current.productCount,
                variantCount: current.variantCount,
                truncated: current.truncated,
                snapshotKey: key,
                detectedAt,
            });
            if (emitBaselineProducts) {
                for (const p of current.products) {
                    await deps.pushData({
                        eventType: 'baseline_product',
                        store: result.store,
                        productId: p.productId,
                        handle: p.handle,
                        title: p.title,
                        vendor: p.vendor,
                        productType: p.productType,
                        url: p.url,
                        variants: p.variants,
                        detectedAt,
                    });
                }
            }
            summary.stores.push({
                store: result.store,
                status: 'ok',
                products: current.productCount,
                variants: current.variantCount,
                truncated: current.truncated,
                baseline: true,
                changes: 0,
            });
            logger.info(`${result.store}: baseline saved (${current.productCount} products, ${current.variantCount} variants).`);
        } else {
            const changes: ChangeRecord[] = diffSnapshots(previous, current, { eventTypes, detectedAt });
            let emitted = 0;
            for (const change of changes) {
                if (!guard.canAfford(EVENT_CHANGE_DETECTED)) {
                    stopAfterStore = true;
                    summary.chargeLimitReached = true;
                    break;
                }
                await deps.pushData(change as unknown as Record<string, unknown>);
                emitted++;
                summary.changesDetected++;
                summary.changesByType[change.eventType] = (summary.changesByType[change.eventType] ?? 0) + 1;
                await guard.charge(EVENT_CHANGE_DETECTED);
                if (!guard.canAfford(EVENT_CHANGE_DETECTED) && emitted < changes.length) {
                    stopAfterStore = true;
                    summary.chargeLimitReached = true;
                    break;
                }
            }
            if (emitted === changes.length) {
                // Only advance the baseline when every detected change was delivered.
                await snapshotStore.setValue(key, current);
            } else {
                logger.warning(
                    `${result.store}: charge limit reached after ${emitted}/${changes.length} changes; keeping previous snapshot so the remaining changes are reported next run.`,
                );
            }
            summary.stores.push({
                store: result.store,
                status: 'ok',
                products: current.productCount,
                variants: current.variantCount,
                truncated: current.truncated,
                baseline: false,
                changes: emitted,
            });
            logger.info(`${result.store}: ${emitted} change(s) detected across ${current.productCount} products.`);
        }

        await guard.charge(EVENT_STORE_CHECKED);

        if (stopAfterStore) {
            summary.storesSkippedDueToChargeLimit = stores.length - i - 1;
            break;
        }
        if (guard.reached && i < stores.length - 1 && !guard.canAfford(EVENT_STORE_CHECKED)) {
            summary.chargeLimitReached = true;
            summary.storesSkippedDueToChargeLimit = stores.length - i - 1;
            logger.warning('Max charge limit reached; stopping before the next store.');
            break;
        }
    }

    if (guard.reached) summary.chargeLimitReached = true;
    summary.chargedEvents = { ...guard.charged };
    summary.finishedAt = now().toISOString();
    await deps.setSummary(summary);
    return summary;
}

async function main(): Promise<void> {
    await Actor.init();
    const input = (await Actor.getInput<ActorInput>()) ?? {};
    try {
        const summary = await runMonitor({
            input,
            openSnapshotStore: async (name) => (await Actor.openKeyValueStore(name)) as unknown as KeyValueStoreLike,
            pushData: (items) => Actor.pushData(items as any),
            setSummary: async (s) => {
                await Actor.setValue('RUN_SUMMARY', s);
            },
            charge: async (eventName) => Actor.charge({ eventName }),
            budget: () => {
                try {
                    const mgr = Actor.getChargingManager();
                    const info = mgr.getPricingInfo();
                    let spent = 0;
                    for (const [name, price] of Object.entries(info.perEventPrices)) {
                        spent += mgr.getChargedEventCount(name) * price;
                    }
                    return {
                        isPayPerEvent: info.isPayPerEvent,
                        maxTotalChargeUsd: info.maxTotalChargeUsd,
                        spentUsd: spent,
                        prices: info.perEventPrices,
                    };
                } catch {
                    return null;
                }
            },
        });
        log.info(
            `Done. Checked ${summary.storesChecked}/${summary.storesRequested} stores, ${summary.changesDetected} changes, ` +
                `${summary.baselineStores} baselines, ${summary.storesRateLimited} rate-limited.` +
                (summary.chargeLimitReached ? ' Stopped early: max charge limit reached.' : ''),
        );
        await Actor.exit(
            summary.chargeLimitReached ? { statusMessage: 'Stopped early: max charge limit reached.' } : undefined,
        );
    } catch (err) {
        await Actor.fail((err as Error).message);
    }
}

const isEntry = (() => {
    const arg = process.argv[1] ?? '';
    return /[\\/]main\.(js|ts)$/.test(arg);
})();

if (isEntry) {
    await main();
}
