"""White-box 6-dimension risk scoring engine and SVG hexagon radar chart for Morpho vaults.

All scores are transparent, deterministic, and computed strictly from a
`VaultSnapshot` + its 6 counterfactual `DetectorResult` objects (no black-box ML).
"""

from __future__ import annotations

import math
import time
from dataclasses import dataclass
from typing import Any

import httpx

from mvcf.detectors import DetectorResult
from mvcf.fetch import MORPHO_API_BASE
from mvcf.state import VaultSnapshot

# Collateral risk tiers (address -> tier 1/2/3).
# Tier 1: Blue-chip ETH/BTC/fiat-backed stablecoins/gold/Sky savings
# Tier 2: Major yield-bearing derivatives / synthetic majors
# Tier 3: Pendle PTs, newer yield wrappers, RWA tokenized equities/credit, unknown contracts
COLLATERAL_TIER_BY_SYMBOL: dict[str, int] = {
    # Tier 1 - Blue-chip / deep liquidity
    "WETH": 1,
    "wstETH": 1,
    "weETH": 1,
    "rETH": 1,
    "cbETH": 1,
    "ezETH": 1,
    "ETHx": 1,
    "swETH": 1,
    "WBTC": 1,
    "cbBTC": 1,
    "tBTC": 1,
    "USDC": 1,
    "USDT": 1,
    "DAI": 1,
    "sDAI": 1,
    "sUSDS": 1,
    "XAUt": 1,
    # Tier 2 - Established yield-bearing / synthetic / institutional wrappers
    "USDe": 2,
    "sUSDe": 2,
    "LBTC": 2,
    "OETH": 2,
    "syrupUSDC": 2,
    "syrupUSDT": 2,
    "steakEURCV": 2,
    "sUSDD": 2,
    "wsrUSD": 2,
}

TIER_BASE_SCORE = {1: 100.0, 2: 78.0, 3: 52.0}

# Weights for the 6 hexagon axes (sum = 1.0)
DIMENSION_WEIGHTS: dict[str, float] = {
    "oracle_resilience": 0.20,
    "crash_resilience": 0.15,
    "liquidity": 0.20,
    "borrower_buffer": 0.15,
    "collateral_quality": 0.20,
    "depositor_diversity": 0.10,
}

DIMENSION_META: list[dict[str, Any]] = [
    {
        "key": "oracle_resilience",
        "label_zh": "抗预言机穿仓",
        "label_en": "Oracle Safety",
        "weight": 0.20,
    },
    {
        "key": "crash_resilience",
        "label_zh": "抗暴跌清算",
        "label_en": "Crash Buffer",
        "weight": 0.15,
    },
    {
        "key": "liquidity",
        "label_zh": "流动性与抗挤兑",
        "label_en": "Liquidity",
        "weight": 0.20,
    },
    {
        "key": "borrower_buffer",
        "label_zh": "借款人安全垫",
        "label_en": "LTV Margin",
        "weight": 0.15,
    },
    {
        "key": "collateral_quality",
        "label_zh": "抵押物品质",
        "label_en": "Collateral",
        "weight": 0.20,
    },
    {
        "key": "depositor_diversity",
        "label_zh": "存户分散度",
        "label_en": "Diversification",
        "weight": 0.10,
    },
]


@dataclass(frozen=True)
class VaultScorecard:
    """Complete white-box risk scorecard for one Morpho vault snapshot."""

    total_score: float
    raw_weighted_score: float
    grade: str
    grade_label_zh: str
    grade_label_en: str
    grade_color: str
    dimensions: dict[str, float]  # each 0..100
    notes_zh: list[str]
    notes_en: list[str]
    caps_triggered_zh: list[str]
    caps_triggered_en: list[str]
    tier_mix: dict[int, float]  # tier -> fraction of total market supply


def _clamp(val: float, lo: float = 0.0, hi: float = 100.0) -> float:
    return max(lo, min(hi, val))


def classify_collateral_tier(symbol: str | None) -> int:
    """Classify a collateral token symbol into Tier 1 / 2 / 3."""
    if not symbol:
        return 3
    if symbol in COLLATERAL_TIER_BY_SYMBOL:
        return COLLATERAL_TIER_BY_SYMBOL[symbol]
    # Pendle PT tokens, tokenized equities (*on), newer synthetic wrappers -> Tier 3
    return 3


def compute_vault_scorecard(
    snap: VaultSnapshot,
    results: list[DetectorResult],
    symbol_map: dict[str, str],
) -> VaultScorecard:
    """Compute a transparent 0-100 risk score across 6 dimensions + hard red-line caps."""
    by_name = {r.name: r for r in results}
    notes_zh: list[str] = []
    notes_en: list[str] = []
    caps_zh: list[str] = []
    caps_en: list[str] = []

    # 1. Oracle freeze resilience (bad debt directly hits depositors -> steep penalty)
    oracle_r = by_name.get("OracleFreezeReplay")
    oracle_bad = oracle_r.headline_metric if oracle_r else 0.0
    oracle_score = _clamp(100.0 * math.exp(-12.0 * oracle_bad))
    if oracle_bad > 0.001:
        notes_zh.append(
            f"预言机冻结场景出现 {oracle_bad:.1%} 潜在坏账 -> 抗预言机维度得 {oracle_score:.0f} 分"
        )
        notes_en.append(
            f"Oracle freeze yields {oracle_bad:.1%} bad debt -> Oracle Safety {oracle_score:.0f}/100"
        )

    # 2. Collateral crash resilience (-20% cascade liquidatable fraction + liquidity gap)
    cascade_r = by_name.get("CollateralCascade")
    cascade_frac = cascade_r.headline_metric if cascade_r else 0.0
    liq_gap = int((cascade_r.evidence or {}).get("liquidity_gap", 0)) if cascade_r else 0
    total_supply_all = sum(m.total_supply_assets for m in snap.markets)
    gap_ratio = (liq_gap / total_supply_all) if total_supply_all > 0 else 0.0
    crash_score = _clamp(100.0 - 150.0 * cascade_frac - 80.0 * gap_ratio)
    if cascade_frac > 0.02:
        notes_zh.append(
            f"抵押品暴跌触发 {cascade_frac:.1%} 债务清算 -> 抗暴跌维度得 {crash_score:.0f} 分"
        )
        notes_en.append(
            f"Collateral shock triggers {cascade_frac:.1%} liquidatable debt -> Crash Buffer {crash_score:.0f}/100"
        )

    # 3. Liquidity & run resilience (depositor exit rationing + utilization breaches + idle ratio)
    exit_r = by_name.get("DepositorExitShock")
    rationed = exit_r.headline_metric if exit_r else 0.0
    util_r = by_name.get("UtilizationInversion")
    breached_frac = util_r.headline_metric if util_r else 0.0

    idle_total = sum(max(0, m.total_supply_assets - m.total_borrow_assets) for m in snap.markets)
    idle_ratio = (idle_total / total_supply_all) if total_supply_all > 0 else 0.0
    # Ideal idle liquidity >= 12%; penalty if idle < 12%
    idle_penalty = max(0.0, (0.12 - idle_ratio) / 0.12) * 25.0
    liquidity_score = _clamp(100.0 - 70.0 * rationed - 45.0 * breached_frac - idle_penalty)
    if rationed > 0.01:
        notes_zh.append(f"头部大户撤资会触发 {rationed:.1%} 提现排期")
        notes_en.append(f"Top depositor exit triggers {rationed:.1%} withdrawal rationing")
    if breached_frac > 0:
        notes_zh.append(f"{breached_frac:.0%} 的底层市场利用率已超警戒线")
        notes_en.append(f"{breached_frac:.0%} of underlying markets exceed target utilization")
    if idle_ratio < 0.10 and total_supply_all > 0:
        notes_zh.append(f"底层闲置可提现流动性偏紧（仅占总供给 {idle_ratio:.1%}）")
        notes_en.append(f"Tight idle liquidity ({idle_ratio:.1%} of total supply)")

    # 4. Borrower leverage margin (near-LLTV debt + unprofitable small positions + weighted LLTV)
    ltv_r = by_name.get("LTVDistributionStress")
    near_lltv = ltv_r.headline_metric if ltv_r else 0.0
    lat_r = by_name.get("LiquidationLatency")
    dust_frac = lat_r.headline_metric if lat_r else 0.0
    weighted_lltv = (
        sum(m.lltv * m.total_supply_assets for m in snap.markets) / total_supply_all
        if total_supply_all > 0
        else 0.86
    )
    # High weighted LLTV (> 0.90) means thinner structural cushion
    lltv_penalty = max(0.0, (weighted_lltv - 0.88) / 0.10) * 18.0
    borrower_score = _clamp(100.0 - 140.0 * near_lltv - 60.0 * dust_frac - lltv_penalty)
    if near_lltv > 0.01:
        notes_zh.append(f"{near_lltv:.1%} 的借款距离清算线不足 5 个百分点")
        notes_en.append(f"{near_lltv:.1%} of debt sits within 5pp of LLTV")
    if weighted_lltv > 0.91:
        notes_zh.append(f"底层加权平均清算线较高（LLTV ≈ {weighted_lltv:.1%}），结构缓冲偏薄")
        notes_en.append(f"High supply-weighted LLTV (~{weighted_lltv:.1%}) leaves thinner cushion")

    # 5. Underlying collateral quality & market diversification
    tier_weights = {1: 0.0, 2: 0.0, 3: 0.0}
    if snap.markets and total_supply_all > 0:
        weighted_tier_score = 0.0
        for m in snap.markets:
            w = m.total_supply_assets / total_supply_all
            sym = symbol_map.get(m.collateral_token.lower())
            tier = classify_collateral_tier(sym)
            tier_weights[tier] += w
            weighted_tier_score += w * TIER_BASE_SCORE[tier]
        # Concentration penalty if single market > 75% or only 1 market
        max_mkt_share = max(m.total_supply_assets / total_supply_all for m in snap.markets)
        div_penalty = 0.0
        if len(snap.markets) == 1:
            div_penalty = 12.0
            notes_zh.append("仅配置 1 个底层抵押市场，缺乏风险分散")
            notes_en.append("Only 1 underlying collateral market (single-market concentration)")
        elif max_mkt_share > 0.75:
            div_penalty = (max_mkt_share - 0.75) * 30.0
        collateral_score = _clamp(weighted_tier_score - div_penalty)
        if tier_weights[3] > 0.10:
            notes_zh.append(
                f"底层含 {tier_weights[3]:.1%} 的 T3 资产（Pendle PT / 合成币 / 链上美股 RWA 或未识别合约）"
            )
            notes_en.append(
                f"{tier_weights[3]:.1%} allocated to Tier-3 collateral (Pendle PT / synthetic / RWA / unknown)"
            )
        elif tier_weights[2] > 0.25:
            notes_zh.append(f"底层含 {tier_weights[2]:.1%} 的 T2 生息衍生品抵押物")
            notes_en.append(f"{tier_weights[2]:.1%} allocated to Tier-2 yield-bearing derivatives")
    else:
        collateral_score = 50.0

    # 6. Depositor diversification (HHI)
    hhi = snap.hhi
    if hhi <= 0.08:
        diversity_score = 100.0
    else:
        diversity_score = _clamp(100.0 - (hhi - 0.08) * 140.0)
    if hhi > 0.25:
        notes_zh.append(f"存户集中度偏高（HHI = {hhi:.3f}），需防范巨鲸同步撤资")
        notes_en.append(f"High depositor concentration (HHI = {hhi:.3f})")

    dimensions = {
        "oracle_resilience": round(oracle_score, 1),
        "crash_resilience": round(crash_score, 1),
        "liquidity": round(liquidity_score, 1),
        "borrower_buffer": round(borrower_score, 1),
        "collateral_quality": round(collateral_score, 1),
        "depositor_diversity": round(diversity_score, 1),
    }

    raw_total = sum(dimensions[k] * w for k, w in DIMENSION_WEIGHTS.items())
    capped_total = raw_total

    # Hard red-line caps (veto rules)
    if any(m.utilization > 1.0 for m in snap.markets):
        capped_total = min(capped_total, 40.0)
        caps_zh.append("触发红线封顶（≤40分）：存在利用率 > 100% 的市场（已产生坏账）")
        caps_en.append("Hard cap (<=40): market with utilization > 100% (active bad debt)")

    if oracle_bad > 0.05:
        capped_total = min(capped_total, 60.0)
        caps_zh.append(f"触发红线封顶（≤60分）：预言机冻结坏账占比达 {oracle_bad:.1%}（> 5%）")
        caps_en.append(f"Hard cap (<=60): oracle freeze bad debt {oracle_bad:.1%} (> 5%)")

    if rationed > 0.50:
        capped_total = min(capped_total, 65.0)
        caps_zh.append(f"触发红线封顶（≤65分）：大户赎回将导致 {rationed:.1%} 提现排期（> 50%）")
        caps_en.append(f"Hard cap (<=65): depositor exit causes {rationed:.1%} rationing (> 50%)")

    final_score = round(_clamp(capped_total), 1)

    if final_score >= 85:
        grade, g_zh, g_en, color = "A", "稳健蓝筹", "Strong / Blue-chip", "#16a34a"
    elif final_score >= 70:
        grade, g_zh, g_en, color = "B", "均衡可控", "Balanced / Moderate", "#2563eb"
    elif final_score >= 55:
        grade, g_zh, g_en, color = "C", "偏激进 / 需关注风险", "Elevated Risk", "#d97706"
    else:
        grade, g_zh, g_en, color = "D", "高危预警", "High Risk", "#dc2626"

    if not notes_zh:
        notes_zh.append("六大维度均无明显扣分项，当前结构稳健、缓冲充足。")
        notes_en.append("No material deductions across all six risk pillars.")

    return VaultScorecard(
        total_score=final_score,
        raw_weighted_score=round(raw_total, 1),
        grade=grade,
        grade_label_zh=g_zh,
        grade_label_en=g_en,
        grade_color=color,
        dimensions=dimensions,
        notes_zh=notes_zh,
        notes_en=notes_en,
        caps_triggered_zh=caps_zh,
        caps_triggered_en=caps_en,
        tier_mix=tier_weights,
    )


def fetch_vault_apy_meta(vault_address: str, chain_id: int = 1) -> dict[str, float | None]:
    """Fetch live APY / netApy / TVL USD metadata from Morpho Blue GraphQL API with retry."""
    query = """
    query VaultApy($address: String!, $chainId: Int!) {
      vaultByAddress(address: $address, chainId: $chainId) {
        state {
          apy
          netApy
          totalAssetsUsd
        }
      }
    }
    """
    for sleep_s in (0.0, 0.8, 2.0, 4.0):
        if sleep_s > 0:
            time.sleep(sleep_s)
        try:
            resp = httpx.post(
                MORPHO_API_BASE,
                json={"query": query, "variables": {"address": vault_address, "chainId": chain_id}},
                timeout=15.0,
            )
            if resp.status_code == 429 or 500 <= resp.status_code < 600:
                continue
            resp.raise_for_status()
            vault = ((resp.json().get("data") or {}).get("vaultByAddress")) or {}
            st = vault.get("state") or {}
            return {
                "apy": float(st["apy"]) if st.get("apy") is not None else None,
                "net_apy": float(st["netApy"]) if st.get("netApy") is not None else None,
                "tvl_usd": float(st["totalAssetsUsd"]) if st.get("totalAssetsUsd") is not None else None,
            }
        except Exception:  # noqa: BLE001
            continue
    return {"apy": None, "net_apy": None, "tvl_usd": None}


def build_hexagon_radar_svg(
    scorecard: VaultScorecard,
    *,
    lang: str = "zh",
    width: int = 540,
    height: int = 400,
) -> str:
    """Render a crisp, straight-edged 6-axis hexagon radar chart as inline SVG."""
    cx = width / 2.0
    cy = height / 2.0
    radius = min(width, height) * 0.31
    n = 6

    def polar_point(idx: int, frac: float, r_override: float | None = None) -> tuple[float, float]:
        # Start at top vertex (-90 deg) and go clockwise
        angle = -math.pi / 2.0 + idx * (2.0 * math.pi / n)
        r = (r_override if r_override is not None else radius) * frac
        return cx + r * math.cos(angle), cy + r * math.sin(angle)

    parts: list[str] = [
        f'<svg viewBox="0 0 {width} {height}" xmlns="http://www.w3.org/2000/svg" '
        f'style="width:100%;max-width:{width}px;height:auto;display:block;margin:0 auto;'
        f'font-family:-apple-system,BlinkMacSystemFont,\'PingFang SC\',\'Hiragino Sans GB\','
        f'\'Microsoft YaHei\',sans-serif;">'
    ]

    # Concentric hexagon grid rings (20, 40, 60, 80, 100)
    for ring in (0.2, 0.4, 0.6, 0.8, 1.0):
        pts = " ".join(f"{polar_point(i, ring)[0]:.1f},{polar_point(i, ring)[1]:.1f}" for i in range(n))
        stroke = "#cbd5e1" if ring < 1.0 else "#94a3b8"
        sw = "1" if ring < 1.0 else "1.4"
        fill = "rgba(148,163,184,0.06)" if ring == 1.0 else "none"
        parts.append(
            f'<polygon points="{pts}" fill="{fill}" stroke="{stroke}" stroke-width="{sw}" />'
        )
        # Numeric ring tick along top axis
        tx, ty = polar_point(0, ring)
        parts.append(
            f'<text x="{tx + 5:.1f}" y="{ty + 4:.1f}" font-size="10" fill="#94a3b8">'
            f"{int(ring * 100)}</text>"
        )

    # Spokes from center to each of the 6 vertices
    for i in range(n):
        vx, vy = polar_point(i, 1.0)
        parts.append(
            f'<line x1="{cx:.1f}" y1="{cy:.1f}" x2="{vx:.1f}" y2="{vy:.1f}" '
            f'stroke="#cbd5e1" stroke-width="1" stroke-dasharray="3,3" />'
        )

    # Data polygon
    scores = [scorecard.dimensions[m["key"]] for m in DIMENSION_META]
    data_pts = [polar_point(i, max(0.05, s / 100.0)) for i, s in enumerate(scores)]
    data_pts_str = " ".join(f"{x:.1f},{y:.1f}" for x, y in data_pts)
    accent = scorecard.grade_color
    parts.append(
        f'<polygon points="{data_pts_str}" fill="{accent}" fill-opacity="0.24" '
        f'stroke="{accent}" stroke-width="2.5" stroke-linejoin="round" />'
    )

    # Vertex dots + outer labels (name + score)
    for i, meta in enumerate(DIMENSION_META):
        px, py = data_pts[i]
        parts.append(
            f'<circle cx="{px:.1f}" cy="{py:.1f}" r="4.5" fill="{accent}" '
            f'stroke="#ffffff" stroke-width="1.5" />'
        )

        lx, ly = polar_point(i, 1.18)
        label = meta["label_zh"] if lang == "zh" else meta["label_en"]
        score_val = scores[i]

        if i == 0:
            anchor, dy_name, dy_score = "middle", -14, 2
        elif i == 3:
            anchor, dy_name, dy_score = "middle", 12, 28
        elif i in (1, 2):
            anchor, dy_name, dy_score = "start", -2, 14
            lx += 4
        else:
            anchor, dy_name, dy_score = "end", -2, 14
            lx -= 4

        parts.append(
            f'<text x="{lx:.1f}" y="{ly + dy_name:.1f}" text-anchor="{anchor}" '
            f'font-size="13" font-weight="600" fill="currentColor">{label}</text>'
        )
        parts.append(
            f'<text x="{lx:.1f}" y="{ly + dy_score:.1f}" text-anchor="{anchor}" '
            f'font-size="12" font-weight="700" fill="{accent}">{score_val:.0f} / 100</text>'
        )

    # Center total score badge
    parts.append(
        f'<circle cx="{cx:.1f}" cy="{cy:.1f}" r="26" fill="rgba(15,23,42,0.82)" '
        f'stroke="{accent}" stroke-width="2" />'
    )
    parts.append(
        f'<text x="{cx:.1f}" y="{cy - 1:.1f}" text-anchor="middle" '
        f'font-size="17" font-weight="700" fill="#ffffff">{scorecard.total_score:.0f}</text>'
    )
    parts.append(
        f'<text x="{cx:.1f}" y="{cy + 14:.1f}" text-anchor="middle" '
        f'font-size="11" font-weight="600" fill="{accent}">{scorecard.grade}</text>'
    )

    parts.append("</svg>")
    return "".join(parts)
