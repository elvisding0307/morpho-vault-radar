import { describe, expect, it } from "vitest";
import {
  computeHhi,
  humanizeAmount,
  positionLtv,
  runAllDetectors,
  runCollateralCascade,
  runOracleFreezeReplay,
} from "./detectors";
import { BrowserVaultLRUCache, normalizeVaultAddress } from "./lruCache";
import { computeVaultScorecard } from "./scoring";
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

describe("detectors & scoring", () => {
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

    // Humanize helper
    expect(humanizeAmount(95_340_290_886_683n, 6, "USDC")).toBe("95.34M USDC");
    expect(computeHhi(snap)).toBeGreaterThan(0.5);
  });

  it("computes 6D white-box scorecard and enforces red-line caps", () => {
    const snap = makeSampleSnapshot();
    const res = runAllDetectors(snap, { oracleDrift: -0.1, collateralShock: -0.2 });
    const sc = computeVaultScorecard(snap, res, {
      "0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0": "wstETH",
    });
    expect(sc.totalScore).toBeGreaterThan(50);
    expect(sc.totalScore).toBeLessThanOrEqual(100);
    expect(sc.tierMix[1]).toBeCloseTo(1.0, 4);

    // Utilization > 100% triggers hard cap <= 40
    const badSnap = makeSampleSnapshot({
      markets: [
        {
          ...snap.markets[0],
          totalBorrowAssets: 11_000_000_000_000n,
        },
      ],
    });
    const badSc = computeVaultScorecard(badSnap, runAllDetectors(badSnap), {
      "0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0": "wstETH",
    });
    expect(badSc.totalScore).toBeLessThanOrEqual(40);
    expect(badSc.grade).toBe("D");
    expect(badSc.capsTriggeredZh.length).toBeGreaterThan(0);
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
});
