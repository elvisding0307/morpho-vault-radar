import { KNOWN_ETHEREUM_SYMBOLS } from "../data/presets";
import type {
  ApyMeta,
  BorrowerPosition,
  DepositorShare,
  MarketState,
  VaultRecord,
  VaultSnapshot,
} from "./types";

export const MORPHO_API_BASE = "https://api.morpho.org";
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const MAX_CONCURRENCY = 6;
const RETRY_BACKOFFS_MS = [800, 1800, 3500];
const META_CACHE_MAX = 4096;

interface MarketConfigRaw {
  market_id: string;
  loan_token: string;
  collateral_token: string;
  oracle_address: string;
  lltv_wad: string;
}

const marketConfigCache = new Map<string, MarketConfigRaw>();
const tokenSymbolCache = new Map<string, string>();
const vaultVersionCache = new Map<string, "v1" | "v2">();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function mapConcurrent<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  async function worker() {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await fn(items[idx], idx);
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

async function getJson<T = Record<string, unknown>>(
  path: string,
  opts: { allow404?: boolean; retry?: boolean; signal?: AbortSignal } = {},
): Promise<T | null> {
  const { allow404 = false, retry = true, signal } = opts;
  const url = path.startsWith("http") ? path : `${MORPHO_API_BASE}${path}`;
  const backoffs = retry ? RETRY_BACKOFFS_MS : [];
  let lastErr: unknown;

  for (let attempt = 0; attempt <= backoffs.length; attempt++) {
    if (attempt > 0) {
      await sleep(backoffs[attempt - 1]);
    }
    try {
      const resp = await fetch(url, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal,
      });
      if (allow404 && resp.status === 404) {
        return null;
      }
      if (resp.status === 429 || (resp.status >= 500 && resp.status < 600)) {
        lastErr = new Error(`Morpho API returned HTTP ${resp.status}`);
        continue;
      }
      if (!resp.ok) {
        throw new Error(`Morpho API HTTP ${resp.status} for ${path}`);
      }
      const payload = (await resp.json()) as Record<string, unknown>;
      if (payload && typeof payload === "object" && payload.error && !("data" in payload)) {
        throw new Error(String(payload.message ?? payload.error));
      }
      return payload as T;
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        throw err;
      }
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

async function detectVaultMeta(
  chainId: number,
  vaultAddress: string,
  signal?: AbortSignal,
): Promise<{ version: "v1" | "v2"; meta: Record<string, unknown> }> {
  const selector = `${chainId}:${vaultAddress}`;
  const cacheKey = `${chainId}:${vaultAddress.toLowerCase()}`;
  const cachedVer = vaultVersionCache.get(cacheKey);
  const order: Array<"v1" | "v2"> = cachedVer
    ? cachedVer === "v1"
      ? ["v1", "v2"]
      : ["v2", "v1"]
    : ["v1", "v2"];

  for (const ver of order) {
    const res = await getJson<{ data?: Record<string, unknown> }>(
      `/v0/vaults-${ver}/${selector}`,
      { allow404: true, signal },
    );
    if (res?.data) {
      if (vaultVersionCache.size < META_CACHE_MAX) {
        vaultVersionCache.set(cacheKey, ver);
      }
      return { version: ver, meta: res.data };
    }
  }
  throw new Error(`Vault ${vaultAddress} not found on chain ${chainId}`);
}

function extractAllocations(
  version: "v1" | "v2",
  payload: Record<string, unknown> | null,
): Array<{ marketId: string; supplyCap: bigint }> {
  const data = (payload?.data as Record<string, unknown> | undefined) ?? {};
  const rawAllocs = (data.allocations as Array<Record<string, unknown>> | undefined) ?? [];
  const capsByMarket = new Map<string, bigint>();

  if (version === "v1") {
    for (const item of rawAllocs) {
      const mid = item.market_id as string | undefined;
      if (!mid) continue;
      const cap = BigInt(String(item.supply_cap ?? "0"));
      const prev = capsByMarket.get(mid) ?? 0n;
      capsByMarket.set(mid, cap > prev ? cap : prev);
    }
  } else {
    for (const adapter of rawAllocs) {
      const caps = (adapter.caps as Array<Record<string, unknown>> | undefined) ?? [];
      for (const capItem of caps) {
        const mid = capItem.market_id as string | undefined;
        if (!mid) continue;
        const cap = BigInt(String(capItem.absolute_cap ?? "0"));
        const prev = capsByMarket.get(mid) ?? 0n;
        capsByMarket.set(mid, cap > prev ? cap : prev);
      }
    }
  }

  return Array.from(capsByMarket.entries()).map(([marketId, supplyCap]) => ({
    marketId,
    supplyCap,
  }));
}

async function fetchMarketConfigsBatch(
  chainId: number,
  marketIds: string[],
  signal?: AbortSignal,
): Promise<Map<string, MarketConfigRaw>> {
  const result = new Map<string, MarketConfigRaw>();
  const missing: string[] = [];

  for (const mid of marketIds) {
    const low = mid.toLowerCase();
    const cached = marketConfigCache.get(`${chainId}:${low}`);
    if (cached) {
      result.set(low, cached);
    } else {
      missing.push(mid);
    }
  }

  for (let i = 0; i < missing.length; i += 50) {
    const chunk = missing.slice(i, i + 50);
    const qs = new URLSearchParams();
    for (const mid of chunk) {
      qs.append("market_selectors", `${chainId}:${mid}`);
    }
    qs.set("limit", String(Math.max(chunk.length, 10)));
    const res = await getJson<{ data?: MarketConfigRaw[] }>(
      `/v0/blue/markets?${qs.toString()}`,
      { signal },
    );
    for (const m of res?.data ?? []) {
      if (!m.market_id) continue;
      const low = m.market_id.toLowerCase();
      result.set(low, m);
      if (marketConfigCache.size < META_CACHE_MAX) {
        marketConfigCache.set(`${chainId}:${low}`, m);
      }
    }
  }
  return result;
}

async function resolveTokenSymbols(
  chainId: number,
  addresses: string[],
  signal?: AbortSignal,
): Promise<Record<string, string>> {
  const out: Record<string, string> = chainId === 1 ? { ...KNOWN_ETHEREUM_SYMBOLS } : {};
  const missing: string[] = [];
  const seen = new Set<string>();

  for (const addr of addresses) {
    if (!addr) continue;
    const low = addr.toLowerCase();
    if (low === ZERO_ADDRESS || seen.has(low)) continue;
    seen.add(low);
    const cached = tokenSymbolCache.get(`${chainId}:${low}`);
    if (cached) {
      out[low] = cached;
    } else if (!out[low]) {
      missing.push(addr);
    }
  }

  if (missing.length > 0) {
    await mapConcurrent(missing, MAX_CONCURRENCY, async (addr) => {
      try {
        const res = await getJson<{ data?: { symbol?: string } }>(
          `/v0/tokens/${chainId}:${addr}`,
          { allow404: true, retry: false, signal },
        );
        const sym = res?.data?.symbol;
        if (sym) {
          const low = addr.toLowerCase();
          out[low] = sym;
          if (tokenSymbolCache.size < META_CACHE_MAX) {
            tokenSymbolCache.set(`${chainId}:${low}`, sym);
          }
        }
      } catch {
        // Best-effort symbol lookup
      }
    });
  }

  return out;
}

/**
 * Single unified browser-native REST v0/v1 vault fetch (V1 & V2, any chain).
 * Avoids duplicate `/vaults` and `/state` round trips.
 */
export async function fetchVaultFromMorpho(
  chainId: number,
  vaultAddress: string,
  signal?: AbortSignal,
): Promise<VaultRecord> {
  const selector = `${chainId}:${vaultAddress}`;
  const { version, meta } = await detectVaultMeta(chainId, vaultAddress, signal);

  const asset = (meta.asset as Record<string, unknown> | undefined) ?? {};
  const loanSymbol = String(asset.symbol ?? "");
  const loanDecimals = Number(asset.decimals ?? 0);
  const loanAssetAddr = String(asset.address ?? "");

  const statePath =
    version === "v1" ? `/v0/vaults-v1/${selector}/state` : `/v1/vaults-v2/${selector}/state`;
  const allocPath = `/v0/vaults-${version}/${selector}/allocations`;
  const apyPath =
    version === "v1"
      ? `/v0/vaults-v1/${selector}/apy-averages`
      : `/v1/vaults-v2/${selector}/apy-averages`;
  const depPath = `/v0/vaults-${version}/${selector}/positions?limit=25`;

  // Parallel core vault queries
  const [stateRes, allocRes, apyRes6h, depRes, loanPriceRes] = await Promise.all([
    getJson<{ data?: Record<string, unknown> }>(statePath, { signal }),
    getJson<Record<string, unknown>>(allocPath, { signal }),
    getJson<{ data?: { apy?: number | null } }>(`${apyPath}?lookback=six_hours`, {
      allow404: true,
      signal,
    }).catch(() => null),
    getJson<{ data?: Array<Record<string, unknown>> }>(depPath, {
      allow404: true,
      signal,
    }).catch(() => null),
    loanAssetAddr
      ? getJson<{ data?: { price?: number | null } }>(
          `/v0/tokens/${chainId}:${loanAssetAddr}/price`,
          { allow404: true, retry: false, signal },
        ).catch(() => null)
      : Promise.resolve(null),
  ]);

  let rawApy = apyRes6h?.data?.apy ?? null;
  if (rawApy === null) {
    const apyRes1d = await getJson<{ data?: { apy?: number | null } }>(
      `${apyPath}?lookback=one_day`,
      { allow404: true, signal },
    ).catch(() => null);
    rawApy = apyRes1d?.data?.apy ?? null;
  }

  const stateData = stateRes?.data ?? {};
  const totalAssets = BigInt(String(stateData.total_assets ?? "0"));
  const totalSharesRaw = BigInt(String(stateData.total_supply ?? "0"));
  const totalShares = totalSharesRaw > 0n ? totalSharesRaw : 1n;
  const block = Number(
    stateData.last_indexed_block ?? meta.last_indexed_block ?? 0,
  );
  const vaultTs = Number(stateData.last_accrual_timestamp ?? 0);

  // Compute gross/net APY & TVL USD
  const netApy = rawApy !== null ? Number(rawApy) : null;
  const feeWad = Number(meta.fee_wad ?? meta.performance_fee_wad ?? 0);
  const feeFrac = feeWad / 1e18;
  const grossApy =
    netApy !== null && feeFrac > 0 && feeFrac < 0.99 ? netApy / (1 - feeFrac) : netApy;

  let tvlUsd: number | null = null;
  const priceVal = loanPriceRes?.data?.price;
  if (priceVal !== null && priceVal !== undefined && loanDecimals > 0) {
    tvlUsd = (Number(totalAssets) / 10 ** loanDecimals) * Number(priceVal);
  }
  const apyMeta: ApyMeta = { apy: grossApy, netApy, tvlUsd };

  // Parse top depositors
  const topDepositors: DepositorShare[] = [];
  for (const it of depRes?.data ?? []) {
    const userAddr = it.user_address as string | undefined;
    const shares = it.shares;
    if (userAddr && shares !== null && shares !== undefined) {
      const s = BigInt(String(shares));
      if (s > 0n) topDepositors.push({ address: userAddr, shares: s });
    }
  }

  // Resolve underlying Blue market configs
  const allocations = extractAllocations(version, allocRes);
  const marketIds = allocations.map((a) => a.marketId);
  const marketConfigs =
    marketIds.length > 0 ? await fetchMarketConfigsBatch(chainId, marketIds, signal) : new Map();

  const activeAllocs: Array<{
    marketId: string;
    supplyCap: bigint;
    cfg: MarketConfigRaw;
  }> = [];
  const uniqueOracles: string[] = [];
  const seenOracles = new Set<string>();
  const collateralAddresses: string[] = [];

  for (const alloc of allocations) {
    const cfg = marketConfigs.get(alloc.marketId.toLowerCase());
    if (!cfg) continue;
    const coll = String(cfg.collateral_token ?? "");
    const loan = String(cfg.loan_token ?? "");
    if (!coll || coll.toLowerCase() === ZERO_ADDRESS || !loan) continue;
    const lltv = BigInt(String(cfg.lltv_wad ?? "0"));
    if (lltv <= 0n || lltv >= 10n ** 18n) continue;
    activeAllocs.push({ marketId: alloc.marketId, supplyCap: alloc.supplyCap, cfg });
    collateralAddresses.push(coll);
    const oracle = String(cfg.oracle_address ?? "");
    if (oracle && oracle.toLowerCase() !== ZERO_ADDRESS && !seenOracles.has(oracle.toLowerCase())) {
      seenOracles.add(oracle.toLowerCase());
      uniqueOracles.push(oracle);
    }
  }

  const perMarketBorrowerLimit = Math.min(
    1000,
    Math.max(100, Math.floor(1000 / Math.max(1, activeAllocs.length)) * 2),
  );

  // Fetch market states, oracle prices, borrow positions, and token symbols concurrently
  const [mStatesList, oracleList, borrowersByMkt, symbolMap] = await Promise.all([
    mapConcurrent(activeAllocs, MAX_CONCURRENCY, async ({ marketId }) => {
      const res = await getJson<{ data?: Record<string, unknown> }>(
        `/v0/blue/markets/${chainId}:${marketId}/state`,
        { signal },
      );
      return [marketId.toLowerCase(), res?.data ?? {}] as const;
    }),
    mapConcurrent(uniqueOracles, MAX_CONCURRENCY, async (oracle) => {
      const res = await getJson<{ data?: { price?: string | number | null } }>(
        `/v0/oracles/${chainId}:${oracle}/state`,
        { allow404: true, signal },
      );
      const raw = res?.data?.price;
      return [oracle.toLowerCase(), raw !== null && raw !== undefined ? BigInt(String(raw)) : 0n] as const;
    }),
    mapConcurrent(activeAllocs, MAX_CONCURRENCY, async ({ marketId }) => {
      try {
        const res = await getJson<{ data?: Array<Record<string, unknown>> }>(
          `/v0/blue/markets/${chainId}:${marketId}/borrow-positions?limit=${perMarketBorrowerLimit}`,
          { allow404: true, signal },
        );
        const list: BorrowerPosition[] = [];
        for (const it of res?.data ?? []) {
          const bAddr = it.borrower_address as string | undefined;
          const mid = String(it.market_id ?? marketId);
          const coll = it.collateral_assets;
          const debt = it.borrow_assets;
          if (bAddr && coll !== null && coll !== undefined && debt !== null && debt !== undefined) {
            const debtBig = BigInt(String(debt));
            if (debtBig > 0n) {
              list.push({
                marketId: mid,
                borrower: bAddr,
                collateral: BigInt(String(coll)),
                debtAssets: debtBig,
              });
            }
          }
        }
        return list;
      } catch {
        return [] as BorrowerPosition[];
      }
    }),
    resolveTokenSymbols(chainId, collateralAddresses, signal),
  ]);

  const mStatesMap = new Map(mStatesList);
  const oracleMap = new Map(oracleList);

  const allBorrowers: BorrowerPosition[] = [];
  const collByMarket = new Map<string, bigint>();
  for (const list of borrowersByMkt) {
    for (const b of list) {
      allBorrowers.push(b);
      const k = b.marketId.toLowerCase();
      collByMarket.set(k, (collByMarket.get(k) ?? 0n) + b.collateral);
    }
  }
  allBorrowers.sort((a, b) => (b.debtAssets > a.debtAssets ? 1 : b.debtAssets < a.debtAssets ? -1 : 0));
  const borrowers = allBorrowers.slice(0, 1000);

  const markets: MarketState[] = [];
  for (const { marketId, supplyCap, cfg } of activeAllocs) {
    const oraclePrice = oracleMap.get(String(cfg.oracle_address ?? "").toLowerCase()) ?? 0n;
    if (oraclePrice <= 0n) continue;
    const ms = mStatesMap.get(marketId.toLowerCase()) ?? {};
    markets.push({
      marketId: cfg.market_id || marketId,
      block: Number(ms.last_indexed_block ?? block ?? 0),
      timestamp: Number(ms.last_accrual_timestamp ?? vaultTs ?? 0),
      collateralToken: cfg.collateral_token,
      loanToken: cfg.loan_token,
      totalSupplyAssets: BigInt(String(ms.total_supply_assets ?? "0")),
      totalBorrowAssets: BigInt(String(ms.total_borrow_assets ?? "0")),
      totalCollateralAssets: collByMarket.get(marketId.toLowerCase()) ?? 0n,
      oraclePrice36Dec: oraclePrice,
      lltvWad: BigInt(String(cfg.lltv_wad ?? "0")),
      supplyCap,
    });
  }

  const snapshot: VaultSnapshot = {
    vaultAddress: String(meta.address ?? vaultAddress),
    vaultName: typeof meta.name === "string" ? meta.name : undefined,
    vaultVersion: version,
    block,
    timestamp: vaultTs,
    totalAssets,
    totalShares,
    loanSymbol,
    loanDecimals,
    topDepositors,
    markets,
    borrowers,
  };

  return {
    chainId,
    vaultAddress: vaultAddress.toLowerCase(),
    snapshot,
    apyMeta,
    symbolMap,
    fetchedAt: Date.now(),
  };
}
