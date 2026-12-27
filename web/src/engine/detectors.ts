import type {
  BorrowerPosition,
  DetectorParams,
  DetectorResult,
  MarketState,
  VaultSnapshot,
} from "./types";

const SCALE_1E36 = 10n ** 36n;
const SCALE_1E18_NUM = 1e18;
const SCALE_LTV_PRECISION = 1_000_000n;

export function marketUtilization(m: MarketState): number {
  if (m.totalSupplyAssets === 0n) {
    return m.totalBorrowAssets > 0n ? Number.POSITIVE_INFINITY : 0;
  }
  return Number((m.totalBorrowAssets * 1_000_000n) / m.totalSupplyAssets) / 1_000_000;
}

export function marketLltv(m: MarketState): number {
  return Number(m.lltvWad) / SCALE_1E18_NUM;
}

export function positionLtv(pos: BorrowerPosition, oraclePrice36Dec: bigint): number {
  if (pos.collateral === 0n) {
    return pos.debtAssets > 0n ? Number.POSITIVE_INFINITY : 0;
  }
  const denom = pos.collateral * oraclePrice36Dec;
  if (denom === 0n) {
    return pos.debtAssets > 0n ? Number.POSITIVE_INFINITY : 0;
  }
  const scaled = (pos.debtAssets * SCALE_1E36 * SCALE_LTV_PRECISION) / denom;
  return Number(scaled) / Number(SCALE_LTV_PRECISION);
}

export function computeHhi(snap: VaultSnapshot): number {
  if (snap.totalShares === 0n || snap.topDepositors.length === 0) {
    return 0;
  }
  let tracked = 0n;
  const shares: bigint[] = [];
  for (const dep of snap.topDepositors) {
    shares.push(dep.shares);
    tracked += dep.shares;
  }
  const tail = snap.totalShares > tracked ? snap.totalShares - tracked : 0n;
  if (tail > 0n) {
    shares.push(tail);
  }
  let sumSq = 0;
  for (const s of shares) {
    const frac = Number((s * 1_000_000n) / snap.totalShares) / 1_000_000;
    sumSq += frac * frac;
  }
  return sumSq;
}

function scaleOracle(oraclePrice36Dec: bigint, signedPct: number): bigint {
  // Compute floor(oraclePrice * (1 + signedPct)) accurately using fixed-point bigint
  const factorBps = BigInt(Math.round((1 + signedPct) * 1_000_000));
  const shocked = (oraclePrice36Dec * factorBps) / 1_000_000n;
  return shocked > 1n ? shocked : 1n;
}

export function ratioBigInt(num: bigint, den: bigint): number {
  if (den <= 0n) return 0;
  return Number((num * 1_000_000n) / den) / 1_000_000;
}

export function humanizeAmount(raw: bigint, decimals: number, symbol: string): string {
  if (decimals <= 0) {
    return `${raw.toLocaleString("en-US")} units`;
  }
  const val = Number(raw) / 10 ** decimals;
  const abs = Math.abs(val);
  let numStr: string;
  if (abs >= 1e9) numStr = `${(val / 1e9).toFixed(2)}B`;
  else if (abs >= 1e6) numStr = `${(val / 1e6).toFixed(2)}M`;
  else if (abs >= 1e3) numStr = `${(val / 1e3).toFixed(2)}K`;
  else numStr = val.toFixed(2);
  return symbol ? `${numStr} ${symbol}` : numStr;
}

export function runOracleFreezeReplay(
  snap: VaultSnapshot,
  driftPct = -0.1,
  badDebtLif = 0.05,
): DetectorResult {
  let badDebt = 0n;
  let totalDebt = 0n;
  let badDebtPositions = 0;
  const perMarket: Record<string, { bad_debt_assets: string; count: number }> = {};

  const badDebtLtv = 1.0 / (1.0 + badDebtLif);
  const marketsById = new Map(snap.markets.map((m) => [m.marketId, m]));

  for (const pos of snap.borrowers) {
    const mkt = marketsById.get(pos.marketId);
    if (!mkt) continue;
    const trueOracle = scaleOracle(mkt.oraclePrice36Dec, driftPct);
    const trueLtv = positionLtv(pos, trueOracle);
    totalDebt += pos.debtAssets;
    if (trueLtv > badDebtLtv) {
      badDebt += pos.debtAssets;
      badDebtPositions += 1;
      const cur = perMarket[pos.marketId] ?? { bad_debt_assets: "0", count: 0 };
      cur.bad_debt_assets = (BigInt(cur.bad_debt_assets) + pos.debtAssets).toString();
      cur.count += 1;
      perMarket[pos.marketId] = cur;
    }
  }

  const fraction = ratioBigInt(badDebt, totalDebt);
  const posWord = badDebtPositions === 1 ? "position" : "positions";
  const signDrift = `${driftPct >= 0 ? "+" : ""}${Math.round(driftPct * 100)}%`;

  return {
    name: "OracleFreezeReplay",
    headlineMetric: fraction,
    headlineUnit: "fraction_bad_debt",
    interpretation:
      `If the oracle freezes while collateral drifts ${signDrift}, ` +
      `${(fraction * 100).toFixed(1)}% of outstanding debt (${badDebtPositions} ${posWord}) ` +
      `crosses the bad-debt frontier (LTV > ${badDebtLtv.toFixed(3)} at LIF ${Math.round(badDebtLif * 100)}%).`,
    evidence: {
      drift_pct: driftPct,
      bad_debt_lif: badDebtLif,
      bad_debt_frontier_ltv: badDebtLtv,
      bad_debt_assets: badDebt.toString(),
      total_debt_assets: totalDebt.toString(),
      bad_debt_positions: badDebtPositions,
      per_market: perMarket,
    },
  };
}

export function runCollateralCascade(snap: VaultSnapshot, shockPct = -0.2): DetectorResult {
  let liquidatableDebt = 0n;
  let totalDebt = 0n;
  let liquidityGap = 0n;
  const perMarketBig = new Map<string, { liq: bigint; idle: bigint; gap: bigint }>();

  const marketsById = new Map(snap.markets.map((m) => [m.marketId, m]));

  for (const pos of snap.borrowers) {
    const mkt = marketsById.get(pos.marketId);
    if (!mkt) continue;
    const shockedOracle = scaleOracle(mkt.oraclePrice36Dec, shockPct);
    const ltvAfter = positionLtv(pos, shockedOracle);
    totalDebt += pos.debtAssets;
    if (ltvAfter > marketLltv(mkt)) {
      liquidatableDebt += pos.debtAssets;
      const bucket = perMarketBig.get(pos.marketId) ?? { liq: 0n, idle: 0n, gap: 0n };
      bucket.liq += pos.debtAssets;
      perMarketBig.set(pos.marketId, bucket);
    }
  }

  const perMarket: Record<string, { liquidatable_debt: string; available_liquidity: string; liquidity_gap: string }> = {};
  for (const [mid, bucket] of perMarketBig.entries()) {
    const mkt = marketsById.get(mid)!;
    const idle =
      mkt.totalSupplyAssets > mkt.totalBorrowAssets
        ? mkt.totalSupplyAssets - mkt.totalBorrowAssets
        : 0n;
    const gap = bucket.liq > idle ? bucket.liq - idle : 0n;
    liquidityGap += gap;
    perMarket[mid] = {
      liquidatable_debt: bucket.liq.toString(),
      available_liquidity: idle.toString(),
      liquidity_gap: gap.toString(),
    };
  }

  const fraction = ratioBigInt(liquidatableDebt, totalDebt);
  const signShock = `${shockPct >= 0 ? "+" : ""}${Math.round(shockPct * 100)}%`;

  return {
    name: "CollateralCascade",
    headlineMetric: fraction,
    headlineUnit: "fraction_liquidatable_debt",
    interpretation:
      `At a ${signShock} collateral shock, ${(fraction * 100).toFixed(1)}% of debt becomes liquidatable; ` +
      `liquidity gap (debt minus idle supply) is ${liquidityGap.toLocaleString("en-US")} loan-asset units.`,
    evidence: {
      shock_pct: shockPct,
      liquidatable_debt_assets: liquidatableDebt.toString(),
      total_debt_assets: totalDebt.toString(),
      liquidity_gap: liquidityGap.toString(),
      per_market: perMarket,
    },
  };
}

export function runDepositorExitShock(snap: VaultSnapshot, topN = 1): DetectorResult {
  if (snap.totalShares === 0n) {
    return {
      name: "DepositorExitShock",
      headlineMetric: 0,
      headlineUnit: "fraction_rationed",
      interpretation: "No shares outstanding.",
      evidence: { top_n: topN },
    };
  }
  let topShares = 0n;
  for (const dep of snap.topDepositors.slice(0, topN)) {
    topShares += dep.shares;
  }
  const exitDemand = (snap.totalAssets * topShares) / snap.totalShares;

  let idleSupply = 0n;
  for (const m of snap.markets) {
    if (m.totalSupplyAssets > m.totalBorrowAssets) {
      idleSupply += m.totalSupplyAssets - m.totalBorrowAssets;
    }
  }

  const rationingGap = exitDemand > idleSupply ? exitDemand - idleSupply : 0n;
  const fraction = ratioBigInt(rationingGap, exitDemand);

  return {
    name: "DepositorExitShock",
    headlineMetric: fraction,
    headlineUnit: "fraction_rationed",
    interpretation:
      `If top-${topN} depositor(s) exit, demand is ${exitDemand.toLocaleString("en-US")} vs idle supply ` +
      `${idleSupply.toLocaleString("en-US")} -> ${(fraction * 100).toFixed(1)}% would be queue-rationed.`,
    evidence: {
      top_n: topN,
      exit_demand_loan_assets: exitDemand.toString(),
      idle_supply_loan_assets: idleSupply.toString(),
      rationing_gap: rationingGap.toString(),
      hhi: computeHhi(snap),
    },
  };
}

export function runUtilizationInversion(snap: VaultSnapshot, targetUtilMax = 0.92): DetectorResult {
  const breached = snap.markets.filter((m) => marketUtilization(m) > targetUtilMax);
  const fraction = breached.length / Math.max(1, snap.markets.length);
  return {
    name: "UtilizationInversion",
    headlineMetric: fraction,
    headlineUnit: "fraction_markets_above_target",
    interpretation:
      `${breached.length} / ${snap.markets.length} markets are above the ` +
      `${Math.round(targetUtilMax * 100)}% utilization band - IRM curves enter the steep regime.`,
    evidence: {
      target_util_max: targetUtilMax,
      breached_markets: breached.map((m) => ({
        market_id: m.marketId,
        utilization: marketUtilization(m),
      })),
    },
  };
}

export function runLiquidationLatency(
  snap: VaultSnapshot,
  gasPriceGwei = 30,
  liquidationGas = 350_000,
  ethPriceUsd = 3500,
  lif = 0.05,
): DetectorResult {
  const loanDecimals = snap.loanDecimals > 0 ? snap.loanDecimals : 6;
  const loanPriceUsd = ["WETH", "ETH", "msETH"].includes(snap.loanSymbol)
    ? ethPriceUsd
    : ["WBTC", "cbBTC", "tBTC"].includes(snap.loanSymbol)
      ? 95_000
      : 1.0;

  const costUsd = gasPriceGwei * 1e-9 * liquidationGas * ethPriceUsd;
  const loanUnit = 10 ** loanDecimals;

  let unprofitableCount = 0;
  let unprofitableDebt = 0n;
  let totalDebt = 0n;

  for (const pos of snap.borrowers) {
    totalDebt += pos.debtAssets;
    const debtUsd = (Number(pos.debtAssets) / loanUnit) * loanPriceUsd;
    const profitUsd = debtUsd * lif;
    if (profitUsd < costUsd) {
      unprofitableCount += 1;
      unprofitableDebt += pos.debtAssets;
    }
  }

  const fraction = ratioBigInt(unprofitableDebt, totalDebt);
  const posWord = unprofitableCount === 1 ? "position" : "positions";

  return {
    name: "LiquidationLatency",
    headlineMetric: fraction,
    headlineUnit: "fraction_unprofitable_to_liquidate",
    interpretation:
      `At ${Math.round(gasPriceGwei)} gwei and ETH $${ethPriceUsd.toLocaleString("en-US")}, ` +
      `liquidation cost is ~$${costUsd.toFixed(2)}; ${(fraction * 100).toFixed(1)}% of debt sits in ` +
      `${unprofitableCount} ${posWord} where liquidator profit (debt x ${Math.round(lif * 100)}%) is below cost.`,
    evidence: {
      gas_price_gwei: gasPriceGwei,
      eth_price_usd: ethPriceUsd,
      lif,
      loan_decimals: loanDecimals,
      loan_price_usd: loanPriceUsd,
      cost_per_liquidation_usd: costUsd,
      unprofitable_positions: unprofitableCount,
      unprofitable_debt_assets: unprofitableDebt.toString(),
      total_debt_assets: totalDebt.toString(),
    },
  };
}

export function runLtvDistributionStress(snap: VaultSnapshot): DetectorResult {
  const marketsById = new Map(snap.markets.map((m) => [m.marketId, m]));
  const ltvs: number[] = [];

  for (const pos of snap.borrowers) {
    const mkt = marketsById.get(pos.marketId);
    if (!mkt) continue;
    const ltv = positionLtv(pos, mkt.oraclePrice36Dec);
    if (ltv > 0 && Number.isFinite(ltv)) {
      ltvs.push(ltv);
    }
  }

  if (ltvs.length === 0) {
    return {
      name: "LTVDistributionStress",
      headlineMetric: 0,
      headlineUnit: "fraction_debt_within_5pp_of_lltv",
      interpretation:
        "No borrower positions in the snapshot - LTV distribution is undefined, so this detector reads zero.",
      evidence: { n_positions: 0 },
    };
  }

  ltvs.sort((a, b) => b - a);
  const top5Idx = Math.max(1, Math.floor((ltvs.length * 5) / 100));
  const top5Avg = ltvs.slice(0, top5Idx).reduce((a, b) => a + b, 0) / top5Idx;

  let nearLltvDebt = 0n;
  let totalDebt = 0n;
  for (const pos of snap.borrowers) {
    const mkt = marketsById.get(pos.marketId);
    if (!mkt) continue;
    totalDebt += pos.debtAssets;
    if (marketLltv(mkt) - positionLtv(pos, mkt.oraclePrice36Dec) < 0.05) {
      nearLltvDebt += pos.debtAssets;
    }
  }

  const fraction = ratioBigInt(nearLltvDebt, totalDebt);
  return {
    name: "LTVDistributionStress",
    headlineMetric: fraction,
    headlineUnit: "fraction_debt_within_5pp_of_lltv",
    interpretation:
      `${(fraction * 100).toFixed(1)}% of outstanding debt sits within 5 percentage points of LLTV. ` +
      `Top-5% LTV avg: ${(top5Avg * 100).toFixed(2)}%.`,
    evidence: {
      top_5pct_ltv_avg: top5Avg,
      median_ltv: ltvs[Math.floor(ltvs.length / 2)],
      n_positions: ltvs.length,
      near_lltv_debt: nearLltvDebt.toString(),
      total_debt_assets: totalDebt.toString(),
    },
  };
}

export function runAllDetectors(
  snap: VaultSnapshot,
  params: Partial<DetectorParams> = {},
): DetectorResult[] {
  const p: DetectorParams = {
    oracleDrift: params.oracleDrift ?? -0.1,
    collateralShock: params.collateralShock ?? -0.2,
    topNExit: params.topNExit ?? 1,
    utilBand: params.utilBand ?? 0.92,
    gasGwei: params.gasGwei ?? 30,
  };
  return [
    runOracleFreezeReplay(snap, p.oracleDrift),
    runCollateralCascade(snap, p.collateralShock),
    runDepositorExitShock(snap, p.topNExit),
    runUtilizationInversion(snap, p.utilBand),
    runLiquidationLatency(snap, p.gasGwei),
    runLtvDistributionStress(snap),
  ];
}

export function formatDetectorZh(r: DetectorResult, snap: VaultSnapshot): string {
  const ev = r.evidence;
  const dec = snap.loanDecimals;
  const sym = snap.loanSymbol;

  if (r.name === "OracleFreezeReplay") {
    const drift = Number(ev.drift_pct ?? 0);
    const nPos = Number(ev.bad_debt_positions ?? 0);
    const frontier = Number(ev.bad_debt_frontier_ltv ?? 0.952);
    const lif = Number(ev.bad_debt_lif ?? 0.05);
    const badAmt = humanizeAmount(BigInt(String(ev.bad_debt_assets ?? "0")), dec, sym);
    return (
      `若预言机冻结期间抵押物实际下跌 ${Math.round(drift * 100)}%，将有 ${(r.headlineMetric * 100).toFixed(1)}% ` +
      `的存量债务（共 ${nPos} 个借款仓位，约 ${badAmt}）跌穿坏账红线（在清算激励 LIF=${Math.round(lif * 100)}% 下，LTV > ${frontier.toFixed(3)}），` +
      `意味着即使预言机恢复更新，扣押抵押物也不足以覆盖债务与清算激励，从而形成实质坏账。`
    );
  }
  if (r.name === "CollateralCascade") {
    const shock = Number(ev.shock_pct ?? 0);
    const liqAmt = humanizeAmount(BigInt(String(ev.liquidatable_debt_assets ?? "0")), dec, sym);
    const gapAmt = humanizeAmount(BigInt(String(ev.liquidity_gap ?? "0")), dec, sym);
    return (
      `若抵押物在单个区块内暴跌 ${Math.round(shock * 100)}%，将有 ${(r.headlineMetric * 100).toFixed(1)}% ` +
      `的债务（约 ${liqAmt}）触发清算；受影响市场的流动性缺口（可清算债务减去池内闲置供给）约为 ${gapAmt}。`
    );
  }
  if (r.name === "DepositorExitShock") {
    const topN = Number(ev.top_n ?? 1);
    const demand = humanizeAmount(BigInt(String(ev.exit_demand_loan_assets ?? "0")), dec, sym);
    const idle = humanizeAmount(BigInt(String(ev.idle_supply_loan_assets ?? "0")), dec, sym);
    return (
      `若前 ${topN} 大存户同时全部撤资，预计赎回需求约为 ${demand}，而底层各市场当前未借出的闲置流动性合计约 ${idle} → ` +
      `将有 ${(r.headlineMetric * 100).toFixed(1)}% 的赎回请求被迫进入提现队列排期，需等待借款人还款。`
    );
  }
  if (r.name === "UtilizationInversion") {
    const target = Number(ev.target_util_max ?? 0.92);
    const breached = Array.isArray(ev.breached_markets) ? ev.breached_markets.length : 0;
    return (
      `当前共有 ${breached} / ${snap.markets.length} 个底层市场超过 ${Math.round(target * 100)}% ` +
      `的利用率警戒线。一旦超过该区间，利率模型（IRM）会急剧飙升，存户提现与挤兑压力叠加放大。`
    );
  }
  if (r.name === "LiquidationLatency") {
    const gas = Number(ev.gas_price_gwei ?? 30);
    const ethP = Number(ev.eth_price_usd ?? 3500);
    const cost = Number(ev.cost_per_liquidation_usd ?? 0);
    const nPos = Number(ev.unprofitable_positions ?? 0);
    const lif = Number(ev.lif ?? 0.05);
    return (
      `在 Gas = ${Math.round(gas)} gwei、ETH = $${ethP.toLocaleString("en-US")} 的假设下，单次清算链上成本约为 $${cost.toFixed(2)}；` +
      `当前有 ${(r.headlineMetric * 100).toFixed(1)}% 的债务（共 ${nPos} 个小额仓位）其清算收益（债务 × ${Math.round(lif * 100)}%）低于 Gas 成本，` +
      `在剧烈波动窗口期容易无人清算并演变为坏账。`
    );
  }
  if (r.name === "LTVDistributionStress") {
    const nPos = Number(ev.n_positions ?? 0);
    if (nPos === 0) {
      return "当前快照中未捕获到有效借款仓位，因此 LTV 分布风险读数为 0%。";
    }
    const top5 = Number(ev.top_5pct_ltv_avg ?? 0);
    const median = Number(ev.median_ltv ?? 0);
    return (
      `当前共有 ${(r.headlineMetric * 100).toFixed(1)}% 的存量债务距离各市场清算线（LLTV）不足 5 个百分点。` +
      `高杠杆前 5% 仓位的平均 LTV 为 ${(top5 * 100).toFixed(2)}%（中位数 LTV 为 ${(median * 100).toFixed(2)}%，共分析 ${nPos} 个仓位），` +
      `轻微的价格下挫即可将这部分仓位推入清算。`
    );
  }
  return r.interpretation;
}
