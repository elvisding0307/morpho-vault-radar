import { computeHhi, marketLltv, marketUtilization } from "./detectors";
import type {
  DetectorResult,
  DimensionKey,
  VaultScorecard,
  VaultSnapshot,
} from "./types";

export const COLLATERAL_TIER_BY_SYMBOL: Record<string, 1 | 2> = {
  // Tier 1 - Blue-chip / deep liquidity / fiat-backed / gold
  WETH: 1,
  wstETH: 1,
  weETH: 1,
  rETH: 1,
  cbETH: 1,
  ezETH: 1,
  ETHx: 1,
  swETH: 1,
  WBTC: 1,
  cbBTC: 1,
  tBTC: 1,
  USDC: 1,
  USDT: 1,
  USDT0: 1,
  USDG: 1,
  USDS: 1,
  EURC: 1,
  DAI: 1,
  sDAI: 1,
  sUSDS: 1,
  XAUt: 1,
  XAUt0: 1,
  PAXG: 1,
  // Tier 2 - Established yield-bearing / synthetic / institutional wrappers
  USDe: 2,
  sUSDe: 2,
  LBTC: 2,
  OETH: 2,
  syrupUSDC: 2,
  syrupUSDT: 2,
  syrupUSDG: 2,
  steakEURCV: 2,
  sUSDD: 2,
  wsrUSD: 2,
  JitoSOL: 2,
  cbXRP: 2,
  cbHYPE: 2,
};

export const TIER_BASE_SCORE: Record<1 | 2 | 3, number> = {
  1: 100.0,
  2: 78.0,
  3: 52.0,
};

export const DIMENSION_WEIGHTS: Record<DimensionKey, number> = {
  oracle_resilience: 0.2,
  crash_resilience: 0.15,
  liquidity: 0.2,
  borrower_buffer: 0.15,
  collateral_quality: 0.2,
  depositor_diversity: 0.1,
};

export const DIMENSION_META: Array<{
  key: DimensionKey;
  labelZh: string;
  labelEn: string;
  weight: number;
}> = [
  { key: "oracle_resilience", labelZh: "抗预言机穿仓", labelEn: "Oracle Safety", weight: 0.2 },
  { key: "crash_resilience", labelZh: "抗暴跌清算", labelEn: "Crash Buffer", weight: 0.15 },
  { key: "liquidity", labelZh: "流动性与抗挤兑", labelEn: "Liquidity", weight: 0.2 },
  { key: "borrower_buffer", labelZh: "借款人安全垫", labelEn: "LTV Margin", weight: 0.15 },
  { key: "collateral_quality", labelZh: "抵押物品质", labelEn: "Collateral", weight: 0.2 },
  { key: "depositor_diversity", labelZh: "存户分散度", labelEn: "Diversification", weight: 0.1 },
];

function clamp(val: number, lo = 0, hi = 100): number {
  return Math.max(lo, Math.min(hi, val));
}

export function classifyCollateralTier(symbol: string | undefined | null): 1 | 2 | 3 {
  if (!symbol) return 3;
  return COLLATERAL_TIER_BY_SYMBOL[symbol] ?? 3;
}

function bigIntRatio(num: bigint, den: bigint): number {
  if (den <= 0n) return 0;
  return Number((num * 1_000_000n) / den) / 1_000_000;
}

export function computeVaultScorecard(
  snap: VaultSnapshot,
  results: DetectorResult[],
  symbolMap: Record<string, string>,
): VaultScorecard {
  const byName = new Map(results.map((r) => [r.name, r]));
  const notesZh: string[] = [];
  const notesEn: string[] = [];
  const capsZh: string[] = [];
  const capsEn: string[] = [];

  // 1. Oracle freeze resilience
  const oracleBad = byName.get("OracleFreezeReplay")?.headlineMetric ?? 0;
  const oracleScore = clamp(100 * Math.exp(-12 * oracleBad));
  if (oracleBad > 0.001) {
    notesZh.push(
      `预言机冻结场景出现 ${(oracleBad * 100).toFixed(1)}% 潜在坏账 → 抗预言机维度得 ${Math.round(oracleScore)} 分`,
    );
    notesEn.push(
      `Oracle freeze yields ${(oracleBad * 100).toFixed(1)}% bad debt -> Oracle Safety ${Math.round(oracleScore)}/100`,
    );
  }

  // 2. Collateral crash resilience
  const cascadeR = byName.get("CollateralCascade");
  const cascadeFrac = cascadeR?.headlineMetric ?? 0;
  const liqGap = BigInt(String(cascadeR?.evidence?.liquidity_gap ?? "0"));
  let totalSupplyAll = 0n;
  for (const m of snap.markets) totalSupplyAll += m.totalSupplyAssets;
  const gapRatio = bigIntRatio(liqGap, totalSupplyAll);
  const crashScore = clamp(100 - 150 * cascadeFrac - 80 * gapRatio);
  if (cascadeFrac > 0.02) {
    notesZh.push(
      `抵押品暴跌触发 ${(cascadeFrac * 100).toFixed(1)}% 债务清算 → 抗暴跌维度得 ${Math.round(crashScore)} 分`,
    );
    notesEn.push(
      `Collateral shock triggers ${(cascadeFrac * 100).toFixed(1)}% liquidatable debt -> Crash Buffer ${Math.round(crashScore)}/100`,
    );
  }

  // 3. Liquidity & run resilience
  const rationed = byName.get("DepositorExitShock")?.headlineMetric ?? 0;
  const breachedFrac = byName.get("UtilizationInversion")?.headlineMetric ?? 0;
  let idleTotal = 0n;
  for (const m of snap.markets) {
    if (m.totalSupplyAssets > m.totalBorrowAssets) {
      idleTotal += m.totalSupplyAssets - m.totalBorrowAssets;
    }
  }
  const idleRatio = bigIntRatio(idleTotal, totalSupplyAll);
  const idlePenalty = Math.max(0, (0.12 - idleRatio) / 0.12) * 25;
  const liquidityScore = clamp(100 - 70 * rationed - 45 * breachedFrac - idlePenalty);
  if (rationed > 0.01) {
    notesZh.push(`头部大户撤资会触发 ${(rationed * 100).toFixed(1)}% 提现排期`);
    notesEn.push(`Top depositor exit triggers ${(rationed * 100).toFixed(1)}% withdrawal rationing`);
  }
  if (breachedFrac > 0) {
    notesZh.push(`${Math.round(breachedFrac * 100)}% 的底层市场利用率已超警戒线`);
    notesEn.push(`${Math.round(breachedFrac * 100)}% of underlying markets exceed target utilization`);
  }
  if (idleRatio < 0.1 && totalSupplyAll > 0n) {
    notesZh.push(`底层闲置可提现流动性偏紧（仅占总供给 ${(idleRatio * 100).toFixed(1)}%）`);
    notesEn.push(`Tight idle liquidity (${(idleRatio * 100).toFixed(1)}% of total supply)`);
  }

  // 4. Borrower leverage margin
  const nearLltv = byName.get("LTVDistributionStress")?.headlineMetric ?? 0;
  const dustFrac = byName.get("LiquidationLatency")?.headlineMetric ?? 0;
  let weightedLltv = 0.86;
  if (totalSupplyAll > 0n && snap.markets.length > 0) {
    weightedLltv = 0;
    for (const m of snap.markets) {
      weightedLltv += marketLltv(m) * bigIntRatio(m.totalSupplyAssets, totalSupplyAll);
    }
  }
  const lltvPenalty = Math.max(0, (weightedLltv - 0.88) / 0.1) * 18;
  const borrowerScore = clamp(100 - 140 * nearLltv - 60 * dustFrac - lltvPenalty);
  if (nearLltv > 0.01) {
    notesZh.push(`${(nearLltv * 100).toFixed(1)}% 的借款距离清算线不足 5 个百分点`);
    notesEn.push(`${(nearLltv * 100).toFixed(1)}% of debt sits within 5pp of LLTV`);
  }
  if (weightedLltv > 0.91) {
    notesZh.push(`底层加权平均清算线较高（LLTV ≈ ${(weightedLltv * 100).toFixed(1)}%），结构缓冲偏薄`);
    notesEn.push(`High supply-weighted LLTV (~${(weightedLltv * 100).toFixed(1)}%) leaves thinner cushion`);
  }

  // 5. Underlying collateral quality & market diversification
  const tierMix: Record<1 | 2 | 3, number> = { 1: 0, 2: 0, 3: 0 };
  let collateralScore = 50;
  if (snap.markets.length > 0 && totalSupplyAll > 0n) {
    let weightedTierScore = 0;
    let maxMktShare = 0;
    for (const m of snap.markets) {
      const w = bigIntRatio(m.totalSupplyAssets, totalSupplyAll);
      if (w > maxMktShare) maxMktShare = w;
      const sym = symbolMap[m.collateralToken.toLowerCase()];
      const tier = classifyCollateralTier(sym);
      tierMix[tier] += w;
      weightedTierScore += w * TIER_BASE_SCORE[tier];
    }
    let divPenalty = 0;
    if (snap.markets.length === 1) {
      divPenalty = 12;
      notesZh.push("仅配置 1 个底层抵押市场，缺乏风险分散");
      notesEn.push("Only 1 underlying collateral market (single-market concentration)");
    } else if (maxMktShare > 0.75) {
      divPenalty = (maxMktShare - 0.75) * 30;
    }
    collateralScore = clamp(weightedTierScore - divPenalty);
    if (tierMix[3] > 0.1) {
      notesZh.push(
        `底层含 ${(tierMix[3] * 100).toFixed(1)}% 的 T3 资产（Pendle PT / 合成币 / 链上美股 RWA 或未识别合约）`,
      );
      notesEn.push(
        `${(tierMix[3] * 100).toFixed(1)}% allocated to Tier-3 collateral (Pendle PT / synthetic / RWA / unknown)`,
      );
    } else if (tierMix[2] > 0.25) {
      notesZh.push(`底层含 ${(tierMix[2] * 100).toFixed(1)}% 的 T2 生息衍生品抵押物`);
      notesEn.push(`${(tierMix[2] * 100).toFixed(1)}% allocated to Tier-2 yield-bearing derivatives`);
    }
  }

  // 6. Depositor diversification (HHI)
  const hhi = computeHhi(snap);
  const diversityScore = hhi <= 0.08 ? 100 : clamp(100 - (hhi - 0.08) * 140);
  if (hhi > 0.25) {
    notesZh.push(`存户集中度偏高（HHI = ${hhi.toFixed(3)}），需防范巨鲸同步撤资`);
    notesEn.push(`High depositor concentration (HHI = ${hhi.toFixed(3)})`);
  }

  const dimensions: Record<DimensionKey, number> = {
    oracle_resilience: Math.round(oracleScore * 10) / 10,
    crash_resilience: Math.round(crashScore * 10) / 10,
    liquidity: Math.round(liquidityScore * 10) / 10,
    borrower_buffer: Math.round(borrowerScore * 10) / 10,
    collateral_quality: Math.round(collateralScore * 10) / 10,
    depositor_diversity: Math.round(diversityScore * 10) / 10,
  };

  let rawTotal = 0;
  for (const key of Object.keys(DIMENSION_WEIGHTS) as DimensionKey[]) {
    rawTotal += dimensions[key] * DIMENSION_WEIGHTS[key];
  }
  let cappedTotal = rawTotal;

  // Hard red-line caps (veto rules)
  if (snap.markets.some((m) => marketUtilization(m) > 1.0)) {
    cappedTotal = Math.min(cappedTotal, 40);
    capsZh.push("触发红线封顶（≤40分）：存在利用率 > 100% 的市场（已产生坏账）");
    capsEn.push("Hard cap (<=40): market with utilization > 100% (active bad debt)");
  }
  if (oracleBad > 0.05) {
    cappedTotal = Math.min(cappedTotal, 60);
    capsZh.push(`触发红线封顶（≤60分）：预言机冻结坏账占比达 ${(oracleBad * 100).toFixed(1)}%（> 5%）`);
    capsEn.push(`Hard cap (<=60): oracle freeze bad debt ${(oracleBad * 100).toFixed(1)}% (> 5%)`);
  }
  if (rationed > 0.5) {
    cappedTotal = Math.min(cappedTotal, 65);
    capsZh.push(`触发红线封顶（≤65分）：大户赎回将导致 ${(rationed * 100).toFixed(1)}% 提现排期（> 50%）`);
    capsEn.push(`Hard cap (<=65): depositor exit causes ${(rationed * 100).toFixed(1)}% rationing (> 50%)`);
  }

  const finalScore = Math.round(clamp(cappedTotal) * 10) / 10;

  let grade: "A" | "B" | "C" | "D";
  let gradeLabelZh: string;
  let gradeLabelEn: string;
  let gradeColor: string;
  if (finalScore >= 85) {
    grade = "A";
    gradeLabelZh = "稳健蓝筹";
    gradeLabelEn = "Strong / Blue-chip";
    gradeColor = "#10b981";
  } else if (finalScore >= 70) {
    grade = "B";
    gradeLabelZh = "均衡可控";
    gradeLabelEn = "Balanced / Moderate";
    gradeColor = "#3b82f6";
  } else if (finalScore >= 55) {
    grade = "C";
    gradeLabelZh = "偏激进 / 需关注风险";
    gradeLabelEn = "Elevated Risk";
    gradeColor = "#f59e0b";
  } else {
    grade = "D";
    gradeLabelZh = "高危预警";
    gradeLabelEn = "High Risk";
    gradeColor = "#ef4444";
  }

  if (notesZh.length === 0) {
    notesZh.push("六大维度均无明显扣分项，当前结构稳健、缓冲充足。");
    notesEn.push("No material deductions across all six risk pillars.");
  }

  return {
    totalScore: finalScore,
    rawWeightedScore: Math.round(rawTotal * 10) / 10,
    grade,
    gradeLabelZh,
    gradeLabelEn,
    gradeColor,
    dimensions,
    notesZh,
    notesEn,
    capsTriggeredZh: capsZh,
    capsTriggeredEn: capsEn,
    tierMix,
  };
}
