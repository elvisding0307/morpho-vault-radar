import { describe, expect, it } from "vitest";
import { formatApy, formatTvlUsd, shortAddr } from "../utils/format";
import {
  computeHhi,
  formatDetectorZh,
  humanizeAmount,
  marketUtilization,
  positionLtv,
  runAllDetectors,
  runCollateralCascade,
  runDepositorExitShock,
  runLiquidationLatency,
  runLtvDistributionStress,
  runOracleFreezeReplay,
  runUtilizationInversion,
} from "./detectors";
import { BrowserVaultLRUCache, normalizeVaultAddress } from "./lruCache";
import { extractAllocations } from "./morphoClient";
import { classifyCollateralTier, computeVaultScorecard } from "./scoring";
import type { VaultRecord, VaultSnapshot } from "./types";

function makeSampleSnapshot(overrides: Partial<VaultSnapshot> = {}): VaultSnapshot {
  return {
    vaultAddress: "0x1111111111111111111111111111111111111111",
    block: 26715831,
    timestamp: 1798300000,
    totalAssets: 10_000_000_000_000n, // 10M USDC
    totalShares: 10_000_000_000_000n,
    loanSymbol: "USDC",
    loanDecimals: 6,
    topDepositors: [
      { address: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", shares: 1_500_000_000_000n },
      { address: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", shares: 800_000_000_000n },
    ],
    markets: [
      {
        marketId: "0xmkt1",
        block: 26715831,
        timestamp: 1798300000,
        collateralToken: "0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0", // wstETH
        loanToken: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
        totalSupplyAssets: 10_000_000_000_000n,
        totalBorrowAssets: 8_000_000_000_000n,
        totalCollateralAssets: 3_000_000_000_000_000_000_000n,
        oraclePrice36Dec: 3_500n * 10n ** 24n, // $3500/ETH in 1e36 * 1e6 / 1e18
        lltvWad: 860_000_000_000_000_000n, // 86%
        supplyCap: 20_000_000_000_000n,
      },
    ],
    borrowers: [
      {
        marketId: "0xmkt1",
        borrower: "0xcccccccccccccccccccccccccccccccccccccccc",
        collateral: 1_000_000_000_000_000_000_000n, // 1000 wstETH ($3.5M)
        debtAssets: 2_800_000_000_000n, // $2.8M USDC -> 80% LTV
      },
      {
        marketId: "0xmkt1",
        borrower: "0xdddddddddddddddddddddddddddddddddddddddd",
        collateral: 2_000_000_000_000_000_000_000n, // 2000 wstETH ($7.0M)
        debtAssets: 3_500_000_000_000n, // $3.5M USDC -> 50% LTV
      },
    ],
    ...overrides,
  };
}

describe("detectors & math", () => {
  it("computes exact BigInt LTV and detects cascade & oracle freeze", () => {
    const snap = makeSampleSnapshot();
    const ltv0 = positionLtv(snap.borrowers[0], snap.markets[0].oraclePrice36Dec);
    expect(ltv0).toBeCloseTo(0.8, 4);

    // At -20% shock, 80% LTV becomes 100% > 86% LLTV -> first borrower liquidatable
    const cascade = runCollateralCascade(snap, -0.2);
    expect(cascade.headlineMetric).toBeCloseTo(2.8 / 6.3, 3);

    // At -20% oracle freeze, 80% LTV becomes 100% > 0.952 -> bad debt
    const oracle = runOracleFreezeReplay(snap, -0.2);
    expect(oracle.headlineMetric).toBeCloseTo(2.8 / 6.3, 3);

    expect(humanizeAmount(95_340_290_886_683n, 6, "USDC")).toBe("95.34M USDC");
    expect(computeHhi(snap)).toBeGreaterThan(0.5);
  });

  it("handles zero-supply, zero-collateral, zero-shares, and empty borrowers safely", () => {
    const snap = makeSampleSnapshot();
    expect(
      marketUtilization({ ...snap.markets[0], totalSupplyAssets: 0n, totalBorrowAssets: 1n }),
    ).toBe(Number.POSITIVE_INFINITY);
    expect(
      marketUtilization({ ...snap.markets[0], totalSupplyAssets: 0n, totalBorrowAssets: 0n }),
    ).toBe(0);
    expect(
      positionLtv({ ...snap.borrowers[0], collateral: 0n, debtAssets: 100n }, 10n ** 36n),
    ).toBe(Number.POSITIVE_INFINITY);
    expect(
      positionLtv({ ...snap.borrowers[0], collateral: 0n, debtAssets: 0n }, 10n ** 36n),
    ).toBe(0);

    const emptySnap = makeSampleSnapshot({ totalShares: 0n, borrowers: [], topDepositors: [] });
    expect(runDepositorExitShock(emptySnap, 1).headlineMetric).toBe(0);
    expect(runLtvDistributionStress(emptySnap).headlineMetric).toBe(0);
    expect(computeHhi(emptySnap)).toBe(0);
  });

  it("evaluates utilization, liquidation latency, depositor exit, and LTV stress", () => {
    const stressedSnap = makeSampleSnapshot({
      topDepositors: [
        { address: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", shares: 5_000_000_000_000n },
      ],
      markets: [
        {
          ...makeSampleSnapshot().markets[0],
          totalBorrowAssets: 9_500_000_000_000n, // 95% util, only 0.5M idle
        },
      ],
      borrowers: [
        // 83% LTV (within 5pp of 86% LLTV)
        {
          marketId: "0xmkt1",
          borrower: "0x1111111111111111111111111111111111111112",
          collateral: 1_000_000_000_000_000_000_000n,
          debtAssets: 2_905_000_000_000n,
        },
        // Tiny dust borrower: $100 USDC debt (profit $5 < gas cost ~$36.75 at 30 gwei)
        {
          marketId: "0xmkt1",
          borrower: "0x1111111111111111111111111111111111111113",
          collateral: 1_000_000_000_000_000_000n,
          debtAssets: 100_000_000n,
        },
      ],
    });

    // Top-1 demands 5M vs 0.5M idle -> 90% rationed
    expect(runDepositorExitShock(stressedSnap, 1).headlineMetric).toBeCloseTo(0.9, 3);
    // 1/1 market above 92% utilization
    expect(runUtilizationInversion(stressedSnap, 0.92).headlineMetric).toBe(1);
    // Almost all debt is within 5pp of LLTV
    expect(runLtvDistributionStress(stressedSnap).headlineMetric).toBeGreaterThan(0.99);
    // Dust position detected
    const latency = runLiquidationLatency(stressedSnap, 30);
    expect(latency.evidence.unprofitable_positions).toBe(1);

    // Every detector formats readable Chinese copy
    for (const res of runAllDetectors(stressedSnap)) {
      const zh = formatDetectorZh(res, stressedSnap);
      expect(zh.length).toBeGreaterThan(15);
    }
  });
});

describe("6D white-box scorecard", () => {
  it("classifies T1/T2/T3 collateral tiers and enforces all 3 red-line hard caps", () => {
    expect(classifyCollateralTier("wstETH")).toBe(1);
    expect(classifyCollateralTier("sUSDe")).toBe(2);
    expect(classifyCollateralTier("PT-sUSDD")).toBe(3);
    expect(classifyCollateralTier(undefined)).toBe(3);

    const snap = makeSampleSnapshot();
    const res = runAllDetectors(snap, { oracleDrift: -0.1, collateralShock: -0.2 });
    const sc = computeVaultScorecard(snap, res, {
      "0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0": "wstETH",
    });
    expect(sc.totalScore).toBeGreaterThan(50);
    expect(sc.totalScore).toBeLessThanOrEqual(100);
    expect(sc.tierMix[1]).toBeCloseTo(1.0, 4);

    // Cap 1: Utilization > 100% -> cap <= 40
    const badUtilSnap = makeSampleSnapshot({
      markets: [{ ...snap.markets[0], totalBorrowAssets: 11_000_000_000_000n }],
    });
    const badUtilSc = computeVaultScorecard(badUtilSnap, runAllDetectors(badUtilSnap), {
      "0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0": "wstETH",
    });
    expect(badUtilSc.totalScore).toBeLessThanOrEqual(40);
    expect(badUtilSc.grade).toBe("D");
    expect(badUtilSc.capsTriggeredZh.length).toBeGreaterThan(0);
    expect(badUtilSc.capsTriggeredEn.length).toBeGreaterThan(0);

    // Cap 2: Oracle bad debt > 5% -> cap <= 60
    const badOracleSc = computeVaultScorecard(
      snap,
      runAllDetectors(snap, { oracleDrift: -0.2 }),
      { "0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0": "wstETH" },
    );
    expect(badOracleSc.totalScore).toBeLessThanOrEqual(60);

    // Cap 3: Depositor exit rationing > 50% -> cap <= 65
    const whaleSnap = makeSampleSnapshot({
      topDepositors: [
        { address: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", shares: 8_000_000_000_000n },
      ],
    });
    const whaleSc = computeVaultScorecard(whaleSnap, runAllDetectors(whaleSnap), {
      "0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0": "wstETH",
    });
    expect(whaleSc.totalScore).toBeLessThanOrEqual(65);
  });
});

describe("morphoClient V1/V2 allocation extraction & format utils", () => {
  it("extracts V1 and V2 market caps and deduplicates by max cap", () => {
    const v1 = extractAllocations("v1", {
      data: {
        allocations: [
          { market_id: "0xm1", supply_cap: "100" },
          { market_id: "0xm1", supply_cap: "250" },
          { market_id: "0xm2", supply_cap: "50" },
        ],
      },
    });
    expect(v1).toEqual([
      { marketId: "0xm1", supplyCap: 250n },
      { marketId: "0xm2", supplyCap: 50n },
    ]);

    const v2 = extractAllocations("v2", {
      data: {
        allocations: [
          {
            adapter_address: "0xadapter",
            caps: [
              { cap_type: "market_v1", market_id: "0xmA", absolute_cap: "500" },
              { cap_type: "market_v1", market_id: "0xmB", absolute_cap: "900" },
            ],
          },
        ],
      },
    });
    expect(v2).toEqual([
      { marketId: "0xmA", supplyCap: 500n },
      { marketId: "0xmB", supplyCap: 900n },
    ]);
  });

  it("formats addresses, APY, and TVL cleanly", () => {
    expect(shortAddr("0xBEEF01735c132Ada46AA9aA4c54623cAA92A64CB")).toBe("0xBEEF...64CB");
    expect(formatApy({ apy: 0.052, netApy: 0.048, tvlUsd: null })).toBe("5.20% (4.80%)");
    expect(formatApy({ apy: 0.052, netApy: 0.052, tvlUsd: null })).toBe("5.20%");
    expect(formatApy({ apy: null, netApy: null, tvlUsd: null })).toBe("N/A");
    expect(formatTvlUsd(1_250_000_000)).toBe("$1.25B");
    expect(formatTvlUsd(42_500_000)).toBe("$42.50M");
    expect(formatTvlUsd(null)).toBe("N/A");
  });
});

describe("BrowserVaultLRUCache", () => {
  const makeRec = (chainId: number, addr: string, fetchedAt: number): VaultRecord => ({
    chainId,
    vaultAddress: addr,
    snapshot: makeSampleSnapshot({ vaultAddress: addr }),
    apyMeta: { apy: 0.05, netApy: 0.048, tvlUsd: 10_000_000 },
    symbolMap: {},
    fetchedAt,
  });

  it("validates addresses, enforces 15m TTL, strict LRU eviction, and singleflight", async () => {
    expect(normalizeVaultAddress("  0xBEEF01735c132Ada46AA9aA4c54623cAA92A64CB ")).toBe(
      "0xbeef01735c132ada46aa9aa4c54623caa92a64cb",
    );
    expect(normalizeVaultAddress("0x123")).toBeNull();

    let now = 1_000_000;
    const cache = new BrowserVaultLRUCache({
      ttlMs: 900_000,
      maxEntries: 2,
      clock: () => now,
    });

    const a = "0x0000000000000000000000000000000000000001";
    const b = "0x0000000000000000000000000000000000000002";
    const c = "0x0000000000000000000000000000000000000003";

    let fetchCount = 0;
    const fetcher = async (cid: number, addr: string) => {
      fetchCount++;
      await new Promise((r) => setTimeout(r, 15));
      return makeRec(cid, addr, now);
    };

    // Concurrent singleflight deduplicates 5 simultaneous calls to 1 fetch
    await Promise.all(Array.from({ length: 5 }, () => cache.getOrFetch(1, a, fetcher)));
    expect(fetchCount).toBe(1);

    // Fetch b, then touch a so b becomes least-recently-used
    await cache.getOrFetch(1, b, fetcher);
    await cache.getOrFetch(1, a, fetcher);
    expect(fetchCount).toBe(2);

    // Insert c -> evicts b, keeps a and c
    await cache.getOrFetch(1, c, fetcher);
    expect(cache.size()).toBe(2);
    expect(cache.getCached(1, a)).not.toBeNull();
    expect(cache.getCached(1, c)).not.toBeNull();
    expect(cache.getCached(1, b)).toBeNull();

    // Advance past 15 min -> triggers refresh
    now += 901_000;
    await cache.getOrFetch(1, a, fetcher);
    expect(fetchCount).toBe(4);
  });

  it("caches 404 not-found negatively for 60s and falls back to stale entry on transient error", async () => {
    let now = 1_000_000;
    const cache = new BrowserVaultLRUCache({
      ttlMs: 900_000,
      negativeTtlMs: 60_000,
      clock: () => now,
    });

    const missing = "0x0000000000000000000000000000000000000099";
    let notFoundCalls = 0;
    const notFoundFetcher = async () => {
      notFoundCalls++;
      throw new Error("Vault not found on chain 1");
    };

    await expect(cache.getOrFetch(1, missing, notFoundFetcher)).rejects.toThrow("not found");
    // Second call within 60s hits negative cache without calling fetcher
    await expect(cache.getOrFetch(1, missing, notFoundFetcher)).rejects.toThrow("not found");
    expect(notFoundCalls).toBe(1);

    // After 61s negative cache expires
    now += 61_000;
    await expect(cache.getOrFetch(1, missing, notFoundFetcher)).rejects.toThrow("not found");
    expect(notFoundCalls).toBe(2);

    // Stale fallback on transient error after TTL expiry
    const a = "0x0000000000000000000000000000000000000001";
    const initial = await cache.getOrFetch(1, a, async (cid, addr) => makeRec(cid, addr, now));
    now += 901_000;
    const fallback = await cache.getOrFetch(1, a, async () => {
      throw new Error("HTTP 503");
    });
    expect(fallback).toEqual(initial);
  });
});
