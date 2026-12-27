import type { VaultRecord } from "./types";

const ETH_ADDR_RE = /^0x[0-9a-fA-F]{40}$/;

export function normalizeVaultAddress(addr: string): string | null {
  const cleaned = addr.trim();
  if (!ETH_ADDR_RE.test(cleaned)) return null;
  return cleaned.toLowerCase();
}

export interface BrowserCacheOptions {
  ttlMs?: number;
  maxEntries?: number;
  negativeTtlMs?: number;
  maxNegativeEntries?: number;
  clock?: () => number;
}

/**
 * Pure in-browser TTL + strict LRU + singleflight vault cache.
 * Zero backend state, zero database, strictly bounded memory footprint.
 */
export class BrowserVaultLRUCache {
  readonly ttlMs: number;
  readonly maxEntries: number;
  readonly negativeTtlMs: number;
  readonly maxNegativeEntries: number;
  private readonly clock: () => number;
  private readonly entries = new Map<string, VaultRecord>();
  private readonly negative = new Map<string, { ts: number; msg: string }>();
  private readonly inflight = new Map<string, Promise<VaultRecord>>();

  constructor(opts: BrowserCacheOptions = {}) {
    this.ttlMs = opts.ttlMs ?? 15 * 60 * 1000; // 15 minutes
    this.maxEntries = Math.max(1, opts.maxEntries ?? 64);
    this.negativeTtlMs = opts.negativeTtlMs ?? 60 * 1000;
    this.maxNegativeEntries = Math.max(1, opts.maxNegativeEntries ?? 128);
    this.clock = opts.clock ?? (() => Date.now());
  }

  private makeKey(chainId: number, normAddr: string): string {
    return `${chainId}:${normAddr}`;
  }

  private touch(key: string, rec: VaultRecord): void {
    this.entries.delete(key);
    this.entries.set(key, rec);
  }

  private put(key: string, rec: VaultRecord): void {
    this.entries.delete(key);
    this.entries.set(key, rec);
    this.negative.delete(key);
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      } else {
        break;
      }
    }
  }

  private recordNegative(key: string, msg: string): void {
    this.negative.delete(key);
    this.negative.set(key, { ts: this.clock(), msg });
    while (this.negative.size > this.maxNegativeEntries) {
      const oldestKey = this.negative.keys().next().value;
      if (oldestKey !== undefined) {
        this.negative.delete(oldestKey);
      } else {
        break;
      }
    }
  }

  private checkNegative(key: string, now: number): string | null {
    const neg = this.negative.get(key);
    if (!neg) return null;
    if (now - neg.ts < this.negativeTtlMs) {
      this.negative.delete(key);
      this.negative.set(key, neg);
      return neg.msg;
    }
    this.negative.delete(key);
    return null;
  }

  getCached(chainId: number, vaultAddress: string): VaultRecord | null {
    const norm = normalizeVaultAddress(vaultAddress);
    if (!norm) return null;
    const key = this.makeKey(chainId, norm);
    const rec = this.entries.get(key);
    if (!rec) return null;
    if (this.clock() - rec.fetchedAt < this.ttlMs) {
      this.touch(key, rec);
      return rec;
    }
    return null;
  }

  async getOrFetch(
    chainId: number,
    vaultAddress: string,
    fetcher: (chainId: number, normAddr: string) => Promise<VaultRecord>,
  ): Promise<VaultRecord> {
    const norm = normalizeVaultAddress(vaultAddress);
    if (!norm) {
      throw new Error(`Invalid EVM address: ${vaultAddress}`);
    }
    const key = this.makeKey(chainId, norm);
    const now = this.clock();

    const existing = this.entries.get(key);
    if (existing && now - existing.fetchedAt < this.ttlMs) {
      this.touch(key, existing);
      return existing;
    }

    const negMsg = this.checkNegative(key, now);
    if (negMsg) {
      throw new Error(negMsg);
    }

    const pending = this.inflight.get(key);
    if (pending) {
      return pending;
    }

    const stale = existing ?? null;
    const promise = (async () => {
      try {
        const fresh = await fetcher(chainId, norm);
        const hasValidApy =
          fresh.apyMeta.apy !== null ||
          fresh.apyMeta.netApy !== null ||
          fresh.apyMeta.tvlUsd !== null;
        const merged: VaultRecord = {
          ...fresh,
          apyMeta: hasValidApy ? fresh.apyMeta : (stale?.apyMeta ?? fresh.apyMeta),
          fetchedAt: this.clock(),
        };
        this.put(key, merged);
        return merged;
      } catch (err) {
        if (stale) {
          return stale;
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.toLowerCase().includes("not found")) {
          this.recordNegative(key, msg);
        }
        throw err;
      } finally {
        this.inflight.delete(key);
      }
    })();

    this.inflight.set(key, promise);
    return promise;
  }

  size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
    this.negative.clear();
  }
}
