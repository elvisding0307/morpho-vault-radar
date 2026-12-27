"""Streamlit dashboard for morpho-vault-counterfactuals (Chinese / English bilingual).

Run locally:
    pip install streamlit
    streamlit run streamlit_app.py

Curator workflow: pick a preset Ethereum mainnet Morpho vault by name (or paste
a custom vault address), inspect the 6-dimension hexagon risk radar + concrete
0-100 score + underlying collateral breakdown, or compare all 12 preset vaults
side-by-side.
"""

from __future__ import annotations

import sys
from datetime import datetime
from pathlib import Path
from typing import Any

import altair as alt
import pandas as pd
import streamlit as st

ROOT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT_DIR))
sys.path.insert(0, str(ROOT_DIR / "src"))

from dashboard_scoring import (  # noqa: E402
    DIMENSION_META,
    build_hexagon_radar_svg,
    classify_collateral_tier,
    compute_vault_scorecard,
)
from mvcf import fetch_token_symbols, run_all_detectors  # noqa: E402
from mvcf.detectors import CollateralCascade, DetectorResult, OracleFreezeReplay  # noqa: E402
from mvcf.report import humanize_amount  # noqa: E402
from mvcf.state import VaultSnapshot  # noqa: E402
from vault_cache import (  # noqa: E402
    VaultLRUCache,
    VaultRecord,
    normalize_vault_address,
)

# Supported EVM networks for Morpho MetaMorpho (V1 & V2) vaults.
CHAIN_CONFIGS: list[dict[str, Any]] = [
    {
        "chain_id": 1,
        "label_zh": "Ethereum 主网",
        "label_en": "Ethereum",
        "slug": "ethereum",
        "explorer_name": "Etherscan",
        "explorer_url": "https://etherscan.io/address/{address}",
        "morpho_url": "https://app.morpho.org/ethereum/vault/{address}",
        "default_gas_gwei": 30,
    },
    {
        "chain_id": 8453,
        "label_zh": "Base",
        "label_en": "Base",
        "slug": "base",
        "explorer_name": "Basescan",
        "explorer_url": "https://basescan.org/address/{address}",
        "morpho_url": "https://app.morpho.org/base/vault/{address}",
        "default_gas_gwei": 1,
    },
    {
        "chain_id": 42161,
        "label_zh": "Arbitrum One",
        "label_en": "Arbitrum One",
        "slug": "arbitrum",
        "explorer_name": "Arbiscan",
        "explorer_url": "https://arbiscan.io/address/{address}",
        "morpho_url": "https://app.morpho.org/arbitrum/vault/{address}",
        "default_gas_gwei": 1,
    },
]
CHAIN_BY_ID: dict[int, dict[str, Any]] = {c["chain_id"]: c for c in CHAIN_CONFIGS}

# Curated Morpho MetaMorpho (V1 & V2) vaults per chain across curators,
# base assets, and collateral risk profiles.
PRESET_VAULTS_BY_CHAIN: dict[int, list[dict[str, str]]] = {
    1: [
        {
            "id": "steakhouse_usdc",
            "name": "Steakhouse USDC",
            "asset": "USDC",
            "address": "0xBEEF01735c132Ada46AA9aA4c54623cAA92A64CB",
            "tag_zh": "大盘蓝筹主力",
            "tag_en": "Blue-chip flagship",
            "desc_zh": "Steakhouse 管理的以太坊主力 USDC 金库，底层以 wstETH/weETH/WBTC/cbBTC 等主流蓝筹抵押品为主。",
            "desc_en": "Steakhouse flagship USDC vault primarily backed by blue-chip ETH/BTC collateral markets.",
        },
        {
            "id": "gauntlet_usdc_prime",
            "name": "Gauntlet USDC Prime",
            "asset": "USDC",
            "address": "0xdd0f28e19C1780eb6396170735D45153D261490d",
            "tag_zh": "纯蓝筹稳健",
            "tag_en": "Conservative blue-chip",
            "desc_zh": "Gauntlet 偏稳健的 Prime 系列 USDC 金库，集中配置 cbBTC/WBTC/wstETH/WETH 等高流动性抵押品。",
            "desc_en": "Gauntlet conservative USDC Prime vault focused on liquid ETH and BTC collateral.",
        },
        {
            "id": "gauntlet_usdc_core",
            "name": "Gauntlet USDC Core",
            "asset": "USDC",
            "address": "0x8eB67A509616cd6A7c1B3c8C21D48FF57df3d458",
            "tag_zh": "高息生息币 / Pendle PT 套娃",
            "tag_en": "Higher-yield / PT & yield-bearing",
            "desc_zh": "Gauntlet Core 系列 USDC 金库，收益明显高于 Prime，底层包含 syrupUSDC、reUSD、Pendle PT 等高息嵌套资产。",
            "desc_en": "Higher-yield USDC vault allocating to yield-bearing credit assets and Pendle PT markets.",
        },
        {
            "id": "gauntlet_usdc_rwa",
            "name": "Gauntlet USDC RWA",
            "asset": "USDC",
            "address": "0xA8875aaeBc4f830524e35d57F9772FfAcbdD6C45",
            "tag_zh": "高息 RWA / 链上美股信贷",
            "tag_en": "High-yield RWA & equities",
            "desc_zh": "主打 RWA 与机构信贷抵押品的高息 USDC 金库，底层包含 SPYon/QQQon（链上美股 ETF）及机构信贷凭证。",
            "desc_en": "RWA-oriented USDC vault backed by tokenized equity ETFs (SPYon/QQQon) and credit markets.",
        },
        {
            "id": "smokehouse_usdc",
            "name": "Smokehouse USDC",
            "asset": "USDC",
            "address": "0xBEeFFF209270748ddd194831b3fa287a5386f5bC",
            "tag_zh": "多元高息（含链上股票/信贷）",
            "tag_en": "Diversified higher-yield",
            "desc_zh": "Steakhouse 旗下偏积极的 Smokehouse 系列 USDC 金库，横跨 15+ 市场（含 weETH、TSLAon、机构信贷等）。",
            "desc_en": "More opportunistic USDC vault spanning 15+ markets including weETH, TSLAon, and credit.",
        },
        {
            "id": "yearn_og_usdc",
            "name": "Yearn OG USDC",
            "asset": "USDC",
            "address": "0xF9bdDd4A9b3A45f980e11fDDE96e16364dDBEc49",
            "tag_zh": "多协议收益币嵌套",
            "tag_en": "Multi-protocol yield wrappers",
            "desc_zh": "Yearn 管理的 USDC 金库，底层配置 USD3、siUSD、Pendle PT-siUSD、OETH 等多协议生息资产。",
            "desc_en": "Yearn-curated USDC vault allocating across USD3, siUSD, Pendle PT-siUSD, and OETH markets.",
        },
        {
            "id": "steakhouse_usdt",
            "name": "Steakhouse USDT",
            "asset": "USDT",
            "address": "0xbEef047a543E45807105E51A8BBEFCc5950fcfBa",
            "tag_zh": "大盘 USDT（含黄金代币 XAUt）",
            "tag_en": "Flagship USDT (incl. XAUt)",
            "desc_zh": "以太坊体量最大的 USDT 金库之一，底层包含黄金代币 XAUt、WBTC、cbBTC、wstETH、sUSDS 等。",
            "desc_en": "Large Steakhouse USDT vault backed by XAUt (gold), WBTC, cbBTC, wstETH, and sUSDS.",
        },
        {
            "id": "smokehouse_usdt",
            "name": "Smokehouse USDT",
            "asset": "USDT",
            "address": "0xA0804346780b4c2e3bE118ac957D1DB82F9d7484",
            "tag_zh": "多市场 USDT（含 sUSDe/reUSD）",
            "tag_en": "Multi-market USDT",
            "desc_zh": "覆盖 15+ 底层市场的 USDT 金库，包含 reUSD、sUSDe、sUSDS、weETH、cbBTC 等多种稳定币与衍生抵押物。",
            "desc_en": "Diversified USDT vault across 15+ markets including reUSD, sUSDe, sUSDS, and weETH.",
        },
        {
            "id": "gauntlet_usdt_frontier",
            "name": "Gauntlet USDT Frontier",
            "asset": "USDT",
            "address": "0x79FD640000F8563A866322483524a4b48f1Ed702",
            "tag_zh": "前沿策略 / 多 Pendle PT",
            "tag_en": "Frontier / Pendle PT heavy",
            "desc_zh": "Gauntlet Frontier 系列 USDT 金库，大量配置 Pendle 固定收益 PT（PT-sUSDD、PT-reUSD 等）与新型生息币。",
            "desc_en": "Frontier USDT strategy heavily allocating into Pendle PT tokens and newer yield-bearing assets.",
        },
        {
            "id": "steakhouse_eth",
            "name": "Steakhouse ETH",
            "asset": "WETH",
            "address": "0xBEEf050ecd6a16c4e7bfFbB52Ebba7846C4b8cD4",
            "tag_zh": "ETH 本位蓝筹",
            "tag_en": "ETH-denominated blue-chip",
            "desc_zh": "Steakhouse 管理的 WETH 本位金库，主要借给 wstETH、WBTC、cbBTC 抵押市场。",
            "desc_en": "Steakhouse WETH vault supplying to wstETH, WBTC, and cbBTC collateral markets.",
        },
        {
            "id": "gauntlet_weth_prime",
            "name": "Gauntlet WETH Prime",
            "asset": "WETH",
            "address": "0x2371e134e3455e0593363cBF89d3b6cf53740618",
            "tag_zh": "ETH 本位 Prime",
            "tag_en": "WETH Prime",
            "desc_zh": "Gauntlet WETH Prime 金库，配置 wstETH、weETH、WBTC、cbBTC 等主流资产。",
            "desc_en": "Gauntlet WETH Prime vault focused on LSTs (wstETH/weETH) and BTC wrappers.",
        },
        {
            "id": "gauntlet_dai_core",
            "name": "Gauntlet DAI Core",
            "asset": "DAI",
            "address": "0x500331c9fF24D9d11aee6B07734Aa72343EA74a5",
            "tag_zh": "DAI + Ethena (USDe/sUSDe)",
            "tag_en": "DAI + Ethena ecosystem",
            "desc_zh": "Gauntlet DAI Core 金库，底层深度配置 USDe、sUSDe、sDAI 及相关 Pendle PT 市场。",
            "desc_en": "Gauntlet DAI vault with significant exposure to USDe, sUSDe, sDAI, and Pendle PT markets.",
        },
    ],
    8453: [
        {
            "id": "base_steakhouse_hy_usdc_v2",
            "name": "Steakhouse High Yield USDC (V2)",
            "asset": "USDC",
            "address": "0xbeeff2490FEffa212faC2f6553682C219E6a8845",
            "tag_zh": "Base 最大体量 / 多元高息",
            "tag_en": "Base flagship / diversified high-yield",
            "desc_zh": "Base 链上规模最大的 Steakhouse V2 高息 USDC 金库，横跨 cbBTC、cbETH、PAXG、USDe/sUSDe、JitoSOL 及机构信贷市场。",
            "desc_en": "Largest Base Steakhouse V2 USDC vault spanning cbBTC, cbETH, PAXG, USDe/sUSDe, JitoSOL, and credit markets.",
        },
        {
            "id": "base_steakhouse_prime_usdc_v2",
            "name": "Steakhouse Prime USDC (V2)",
            "asset": "USDC",
            "address": "0xbeef0e0834849aCC03f0089F01f4F1Eeb06873C9",
            "tag_zh": "Base 纯蓝筹主力 (V2)",
            "tag_en": "Base blue-chip flagship (V2)",
            "desc_zh": "Steakhouse Base V2 Prime 系列 USDC 金库，聚焦 WETH、wstETH、cbETH、cbBTC 等高流动性蓝筹抵押品。",
            "desc_en": "Steakhouse Base V2 Prime USDC vault focused on WETH, wstETH, cbETH, and cbBTC collateral.",
        },
        {
            "id": "base_gauntlet_usdc_prime_v1",
            "name": "Gauntlet USDC Prime (V1)",
            "asset": "USDC",
            "address": "0xeE8F4eC5672F09119b96Ab6fB59C27E1b7e44b61",
            "tag_zh": "Base 经典蓝筹 (V1)",
            "tag_en": "Base blue-chip V1",
            "desc_zh": "Gauntlet 在 Base 链上长期运行的主力 V1 USDC 金库，底层以 cbBTC、WETH、wstETH、cbETH 为主。",
            "desc_en": "Gauntlet flagship V1 USDC vault on Base backed by cbBTC, WETH, wstETH, and cbETH.",
        },
        {
            "id": "base_gauntlet_usdc_prime_v2",
            "name": "Gauntlet USDC Prime (V2)",
            "asset": "USDC",
            "address": "0x050cE30b927Da55177A4914EC73480238BAD56f0",
            "tag_zh": "Gauntlet V2 蓝筹",
            "tag_en": "Gauntlet V2 blue-chip",
            "desc_zh": "Gauntlet Base V2 Prime 金库，面向主流 ETH/BTC 抵押市场提供稳健 USDC 流动性。",
            "desc_en": "Gauntlet Base V2 Prime vault supplying USDC to core ETH and BTC collateral markets.",
        },
        {
            "id": "base_steakhouse_usdc_v1",
            "name": "Steakhouse USDC (V1)",
            "asset": "USDC",
            "address": "0xbeeF010f9cb27031ad51e3333f9aF9C6B1228183",
            "tag_zh": "Steakhouse V1 蓝筹",
            "tag_en": "Steakhouse V1 blue-chip",
            "desc_zh": "Steakhouse Base 经典 V1 USDC 金库，底层配置 cbBTC、WETH、cbETH、wstETH 等主流市场。",
            "desc_en": "Classic Steakhouse V1 USDC vault on Base allocating to cbBTC, WETH, cbETH, and wstETH.",
        },
        {
            "id": "base_spark_usdc",
            "name": "Spark USDC Vault",
            "asset": "USDC",
            "address": "0x7BfA7C4f149E7415b73bdeDfe609237e29CBF34A",
            "tag_zh": "Spark 生态 USDC",
            "tag_en": "Spark ecosystem USDC",
            "desc_zh": "Spark（Sky 生态）在 Base 上管理的 Morpho USDC 金库，偏重蓝筹加密资产抵押市场。",
            "desc_en": "Spark-curated Morpho USDC vault on Base allocating to liquid crypto collateral markets.",
        },
        {
            "id": "base_moonwell_eth",
            "name": "Moonwell Flagship ETH",
            "asset": "WETH",
            "address": "0xa0E430870c4604CcfC7B38Ca7845B1FF653D0ff1",
            "tag_zh": "Base ETH 本位旗舰",
            "tag_en": "Base WETH flagship",
            "desc_zh": "Moonwell 管理的 Base WETH 旗舰金库，底层覆盖 wstETH、cbETH、weETH、rETH、cbBTC 与 USDC。",
            "desc_en": "Moonwell flagship WETH vault on Base backed by wstETH, cbETH, weETH, rETH, cbBTC, and USDC.",
        },
        {
            "id": "base_moonwell_usdc",
            "name": "Moonwell Flagship USDC",
            "asset": "USDC",
            "address": "0xc1256Ae5FF1cf2719D4937adb3bbCCab2E00A2Ca",
            "tag_zh": "Moonwell USDC 旗舰",
            "tag_en": "Moonwell USDC flagship",
            "desc_zh": "Moonwell 管理的 Base 旗舰 USDC 金库，聚焦 Base 生态高流动性抵押资产。",
            "desc_en": "Moonwell flagship USDC vault on Base targeting liquid Base ecosystem collateral.",
        },
        {
            "id": "base_steakhouse_eurc",
            "name": "Steakhouse EURC",
            "asset": "EURC",
            "address": "0xBeEF086b8807Dc5E5A1740C5E3a7C4c366eA6ab5",
            "tag_zh": "欧元稳定币 EURC",
            "tag_en": "Euro stablecoin EURC",
            "desc_zh": "Steakhouse 在 Base 链上管理的欧元稳定币 EURC 金库。",
            "desc_en": "Steakhouse EURC vault on Base providing euro-denominated lending liquidity.",
        },
        {
            "id": "base_moonwell_cbbtc",
            "name": "Moonwell Frontier cbBTC",
            "asset": "cbBTC",
            "address": "0x543257eF2161176D7C8cD90BA65C2d4CaEF5a796",
            "tag_zh": "BTC 本位 (cbBTC)",
            "tag_en": "BTC-denominated (cbBTC)",
            "desc_zh": "Moonwell 管理的 Base cbBTC 本位金库，面向比特币本位生息需求。",
            "desc_en": "Moonwell cbBTC-denominated vault on Base.",
        },
    ],
    42161: [
        {
            "id": "arb_gauntlet_usdg_v2",
            "name": "Gauntlet USDG Premium (V2)",
            "asset": "USDG",
            "address": "0x390c1bb01F3F627144a40617e287d4cE3D5aBCfa",
            "tag_zh": "Arbitrum 最大体量 USDG",
            "tag_en": "Arbitrum flagship USDG",
            "desc_zh": "Arbitrum 上体量领先的 Gauntlet V2 USDG 金库，底层配置 syrupUSDG 与 GLV 市场。",
            "desc_en": "Leading Arbitrum Gauntlet V2 USDG vault allocating to syrupUSDG and GLV markets.",
        },
        {
            "id": "arb_steakhouse_usdg_v2",
            "name": "Steakhouse USDG Pro (V2)",
            "asset": "USDG",
            "address": "0xbeeFf72B77e7584a450E887125F25E8D8819016a",
            "tag_zh": "Steakhouse USDG 大盘",
            "tag_en": "Steakhouse USDG Pro",
            "desc_zh": "Steakhouse 在 Arbitrum 上管理的大体量 V2 USDG 金库，主要配置 syrupUSDG 市场。",
            "desc_en": "Large Steakhouse V2 USDG vault on Arbitrum allocating primarily to syrupUSDG.",
        },
        {
            "id": "arb_bitget_steakhouse_usdt_v2",
            "name": "Bitget x Steakhouse USDT (V2)",
            "asset": "USDT0",
            "address": "0xbeeff77CE5C059445714E6A3490E273fE7F2492F",
            "tag_zh": "多市场 USDT0（含黄金/PT）",
            "tag_en": "Multi-market USDT0",
            "desc_zh": "Arbitrum 链上横跨 10+ 市场的 USDT0 金库，底层包含 WBTC、WETH、wstETH、XAUt0、syrupUSDC 及 Pendle PT。",
            "desc_en": "Diversified Arbitrum USDT0 V2 vault across WBTC, WETH, wstETH, XAUt0, syrupUSDC, and Pendle PTs.",
        },
        {
            "id": "arb_gauntlet_usdc_prime_v2",
            "name": "Gauntlet USDC Prime (V2)",
            "asset": "USDC",
            "address": "0x610D151aE40662AE148cdBaaE1Ea5904b6AFAE78",
            "tag_zh": "Arbitrum 蓝筹 USDC (V2)",
            "tag_en": "Arbitrum blue-chip USDC (V2)",
            "desc_zh": "Gauntlet Arbitrum V2 Prime USDC 金库，集中配置 WBTC、WETH、wstETH、sUSDS 等核心资产。",
            "desc_en": "Gauntlet Arbitrum V2 Prime USDC vault focused on WBTC, WETH, wstETH, and sUSDS.",
        },
        {
            "id": "arb_bitget_steakhouse_usdc_v2",
            "name": "Bitget x Steakhouse USDC (V2)",
            "asset": "USDC",
            "address": "0xbeeff1D5dE8F79ff37a151681100B039661da518",
            "tag_zh": "多市场高息 USDC (V2)",
            "tag_en": "Diversified USDC (V2)",
            "desc_zh": "Steakhouse 管理的 Arbitrum 多市场 USDC 金库，覆盖 WBTC、WETH、XAUt0、syrupUSDC、siUSD、PT-USDai 等。",
            "desc_en": "Steakhouse diversified Arbitrum USDC V2 vault across blue-chip, gold, and yield wrappers.",
        },
        {
            "id": "arb_steakhouse_hy_usdc_v1",
            "name": "Steakhouse High Yield USDC (V1)",
            "asset": "USDC",
            "address": "0x5c0C306Aaa9F877de636f4d5822cA9F2E81563BA",
            "tag_zh": "Steakhouse V1 多元 USDC",
            "tag_en": "Steakhouse V1 USDC",
            "desc_zh": "Steakhouse 在 Arbitrum 上的 V1 USDC 金库，配置 WBTC、WETH、wstETH、weETH、XAUt0、sUSDS、syrupUSDC。",
            "desc_en": "Steakhouse Arbitrum V1 USDC vault backed by WBTC, WETH, wstETH, weETH, XAUt0, sUSDS, and syrupUSDC.",
        },
        {
            "id": "arb_gauntlet_usdc_prime_v1",
            "name": "Gauntlet USDC Prime (V1)",
            "asset": "USDC",
            "address": "0x7c574174DA4b2be3f705c6244B4BfA0815a8B3Ed",
            "tag_zh": "Gauntlet V1 稳健蓝筹",
            "tag_en": "Gauntlet V1 blue-chip",
            "desc_zh": "Gauntlet 在 Arbitrum 上的经典 V1 Prime USDC 金库，主打低波动蓝筹抵押市场。",
            "desc_en": "Gauntlet conservative V1 USDC Prime vault on Arbitrum.",
        },
        {
            "id": "arb_hyperithm_usdc_v1",
            "name": "Hyperithm USDC Apex (V1)",
            "asset": "USDC",
            "address": "0x4B6F1C9E5d470b97181786b26da0d0945A7cf027",
            "tag_zh": "Hyperithm 策略金库",
            "tag_en": "Hyperithm curated USDC",
            "desc_zh": "Hyperithm 在 Arbitrum 上管理的 V1 USDC 金库。",
            "desc_en": "Hyperithm-curated V1 USDC vault on Arbitrum.",
        },
        {
            "id": "arb_gauntlet_usdc_core_v1",
            "name": "Gauntlet USDC Core (V1)",
            "asset": "USDC",
            "address": "0x7e97fa6893871A2751B5fE961978DCCb2c201E65",
            "tag_zh": "Gauntlet V1 Core 进取",
            "tag_en": "Gauntlet V1 Core",
            "desc_zh": "Gauntlet 在 Arbitrum 上的 V1 Core 系列 USDC 金库，收益定位高于 Prime。",
            "desc_en": "Gauntlet Arbitrum V1 Core USDC vault with higher-yield market exposure.",
        },
    ],
}

# Backward-compatible Ethereum preset list alias.
PRESET_VAULTS: list[dict[str, str]] = PRESET_VAULTS_BY_CHAIN[1]

# Well-known Ethereum mainnet collateral token symbols for display convenience.
KNOWN_COLLATERAL_SYMBOLS: dict[str, str] = {
    "0xc26a6fa2c37b38e549a4a1807543801db684f99c": "AA_FalconXUSDC",
    "0x997e2efbce91d170b00ea402e35a66c887ee1da9": "AUTO",
    "0x8236a87084f8b84306f72007f36f2618a5634494": "LBTC",
    "0x856c4efb76c1d1ae02e20ceb03a2a6a08b0b8dc3": "OETH",
    "0x19ebb35279a16207ec4ba82799cc64715065f7f6": "PRIME",
    "0x7f47c3e6b2c00fc4eb4d5ae50d0ab0ab6888eb4d": "PT-USD3-17DEC2026",
    "0x9db38d74a0d29380899ad354121dfb521adb0548": "PT-USDG-28MAY2026",
    "0xffec096c087c13cc268497b89a613cace4df9a48": "PT-USDS-14AUG2025",
    "0xbc6736d346a5ebc0debc997397912cd9b8fae10a": "PT-USDe-25SEP2025",
    "0x917459337caac939d41d7493b3999f571d20d667": "PT-USDe-31JUL2025",
    "0x5fa2b8e778eefc416811cd13322fac6eb36f29e0": "PT-reUSD-20MAY2027",
    "0xd341a146a4fd20ea89898e4d86ae1829bf3a1c23": "PT-sUSDD-27AUG2026",
    "0x3b3fb9c57858ef816833dc91565efcd85d96f634": "PT-sUSDE-31JUL2025",
    "0xdc169abe56461a2e0c034da431ac2a3ebf596094": "PT-sUSDS-26NOV2026",
    "0x76543ac61ba84c6feeee76c6a918127bf0ca5fd1": "PT-siUSD-7JAN2027",
    "0x2d3c279e5fcdf5b793c0a75ed90738d7369b0b83": "PT-stcUSD-23JUL2026",
    "0x0e397938c1aa0680954093495b70a9f5e2249aba": "QQQon",
    "0xfedc5f4a6c38211c1338aa411018dfaf26612c08": "SPYon",
    "0xf6b1117ec07684d3958cad8beb1b302bfd21103f": "TSLAon",
    "0x14d60e7fdc0d71d8611742720e4c50e7a974020c": "USCC",
    "0x056b269eb1f75477a8666ae8c7fe01b64dd55ecc": "USD3",
    "0x4c9edd5852cd905f086c759e8383e09bff1e68b3": "USDe",
    "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599": "WBTC",
    "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2": "WETH",
    "0xd2af830e8cbdfed6cc11bab697bb25496ed6fa62": "WOUSD",
    "0x68749665ff8d2d112fa859aa293f07a622782f38": "XAUt",
    "0x0bc529c00c6401aef6d220be8c6ea1667f6ad93e": "YFI",
    "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf": "cbBTC",
    "0x238a700ed6165261cf8b2e544ba797bc11e466ba": "mF-ONE",
    "0x5086bf358635b81d8c47c66d1c8b9e567db70c72": "reUSD",
    "0x83f20f44975d03b1b09e64809b757c47f942beea": "sDAI",
    "0xc5d6a7b61d18afa11435a889557b068bb9f29930": "sUSDD",
    "0xa3931d71877c0e7a3148cb7eb4463524fec27fbd": "sUSDS",
    "0x9d39a5de30e57443bff2a8307a4256c8797a3497": "sUSDe",
    "0xdbdc1ef57537e34680b898e1febd3d68c7389bcb": "siUSD",
    "0x88887be419578051ff9f4eb6c858a951921d8888": "stcUSD",
    "0xbeef0c075da5d01112ae5cf34d257074fb5ddb2f": "steakEURCV",
    "0x80ac24aa929eaf5013f6436cda2a7ba190f5cc0b": "syrupUSDC",
    "0x356b8d89c1e1239cbbb9de4815c39a1474d5ba7d": "syrupUSDT",
    "0x18084fba666a33d37592fa2633fd49a74dd93a88": "tBTC",
    "0x4614f7a56a3eb83b2ff9fa4b4b9575b28fb68644": "wFalconX",
    "0xcd5fe23c85820f7b72d0926fc9b05b43e359b7ee": "weETH",
    "0xb8d692e46d624b3c650282ed3011bf6d7b1db5e8": "wmGLO",
    "0xd3fd63209fa2d55b07a0f6db36c2f43900be3094": "wsrUSD",
    "0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0": "wstETH",
    "0xae78736cd615f374d3085123a210448e74fc6393": "rETH",
    "0xbe9895146f7af43049ca1c1ae358b0541ea49704": "cbETH",
    "0xbf5495efe5db9ce00f80364c8b423567e58d2110": "ezETH",
    "0xa35b1b31ce002fbf2058d22f30f95d405200a15b": "ETHx",
    "0xf951e335afb289353dc249e82926178eac7ded78": "swETH",
    "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48": "USDC",
    "0xdac17f958d2ee523a2206206994597c13d831ec7": "USDT",
    "0x6b175474e89094c44da98b954eedeac495271d0f": "DAI",
}

TEXT: dict[str, dict[str, str]] = {
    "zh": {
        "page_title": "Morpho 多链金库风险穿透与六维评分",
        "title": "Morpho MetaMorpho — 抵押物穿透与六维风险评分看板",
        "caption": (
            "支持 Ethereum、Base 与 Arbitrum One 链上 Morpho 金库（V1 / V2），运行纯函数压力测试与白盒六维评分（只读、零私钥风险）。"
            "在左侧栏切换网络、金库并调节冲击参数，六边形雷达图与分数将实时重算。"
        ),
        "tab_single": "单金库深度体检",
        "tab_compare": "{chain} 预置金库横向对比榜 ({n})",
        "source_header": "网络与金库",
        "chain_select_label": "选择网络",
        "chain_select_help": "切换要分析的链（支持 Ethereum 主网、Base 与 Arbitrum One）。",
        "vault_select_label": "选择金库",
        "vault_select_help": "已内置当前链上代表性 Morpho 金库（含 V1 / V2），按名称切换即可分析；也可选最后一项手动粘贴任意合约地址。",
        "vault_custom_option": "自定义合约地址 (手动输入 0x...)",
        "vault_addr_label": "自定义金库合约地址 (0x...)",
        "vault_addr_help": "输入当前所选链上任意 MetaMorpho V1 或 V2 金库合约地址。",
        "invalid_addr": "请输入合法的 EVM 合约地址（以 0x 开头的 40 位十六进制字符）。",
        "sync_pending": "--",
        "vault_synced_at": "数据更新时间",
        "current_vault_prefix": "当前分析金库",
        "contract_label": "合约地址",
        "params_header": "压力测试参数",
        "oracle_drift": "预言机冻结期间抵押物跌幅 (%)",
        "oracle_drift_help": "假设预言机卡死不更新期间，真实抵押物价格下跌的幅度。",
        "collateral_shock": "抵押物单区块暴跌幅度 (%)",
        "collateral_shock_help": "模拟极端行情下抵押品价格瞬间跳水的百分比。",
        "top_n_exit": "前 N 大存户同时赎回 (Top-N)",
        "top_n_exit_help": "模拟排名前 N 的巨鲸存户同时撤资，检验金库是否会出现提现排期。",
        "util_band": "借贷利用率警戒线 (%)",
        "util_band_help": "超过该利用率后，利率曲线进入陡峭区间，挤兑和提现风险迅速放大。",
        "gas_gwei": "链上 Gas 价格 (gwei)",
        "gas_gwei_help": "用于估算清算人执行一次清算的链上成本，判断小额仓位是否会因无利可图而滞留。",
        "load_error": "快照加载失败",
        "loading_vault": "正在加载 {chain} ·「{vault}」数据中，请稍候...",
        "score_header": "综合安全评分与六边形六维图",
        "score_total": "综合安全分",
        "score_grade": "风险评级",
        "score_apy": "实时 APY（净 APY）",
        "score_deductions": "白盒扣分与风险诊断",
        "score_formula": "查看六维权重与红线封顶规则",
        "score_formula_md": (
            "- **六维权重**：抗预言机穿仓 `20%` · 抗暴跌清算 `15%` · 流动性与抗挤兑 `20%` · "
            "借款人安全垫 `15%` · 底层抵押物品质 `20%` · 存户分散度 `10%`\n"
            "- **抵押物分层**：`T1 蓝筹`（100分，ETH/BTC/主流稳定币/黄金）· "
            "`T2 衍生生息`（78分，USDe/sUSDe/syrupUSDC 等）· "
            "`T3 套娃/RWA/未知`（52分，Pendle PT/链上美股/新型合成币/未识别合约）\n"
            "- **一票否决红线**：任一市场利用率 > 100% 封顶 `40` 分；预言机冻结坏账 > 5% 封顶 `60` 分；大户撤资排期 > 50% 封顶 `65` 分。"
        ),
        "metric_block": "区块高度",
        "metric_block_live": "最新主网状态",
        "metric_assets": "金库总资产",
        "metric_markets": "底层抵押市场数",
        "metric_hhi": "存户集中度 (HHI)",
        "metric_hhi_help": "赫芬达尔指数，范围 0~1。越接近 1 代表资金越集中在少数巨鲸存户手中。",
        "markets_header": "底层抵押市场穿透一览",
        "markets_caption": "展示该金库将资金实际借给了哪些抵押品市场、所属风险分层，以及各市场的利用率与清算红线（LLTV）。",
        "col_collateral": "底层抵押物",
        "col_tier": "风险分层",
        "tier_1": "T1 蓝筹",
        "tier_2": "T2 生息衍生",
        "tier_3": "T3 套娃/RWA/未知",
        "col_market_id": "市场 ID",
        "col_supply": "市场总供给",
        "col_borrow": "已借出规模",
        "col_idle": "可用闲置流动性",
        "col_util": "利用率",
        "col_lltv": "清算线 (LLTV)",
        "col_cap": "金库供给上限",
        "risk_header": "六大反事实风险指标",
        "sweep_header": "敏感性压力曲线",
        "sweep_cascade": "抵押物连锁清算 — 不同跌幅下的可清算债务占比",
        "sweep_oracle": "预言机冻结 — 不同偏移幅度下的坏账占比",
        "chart_shock_x": "抵押物下跌幅度 (%)",
        "chart_drift_x": "预言机冻结期间下跌幅度 (%)",
        "chart_frac_y": "风险债务占比",
        "findings_header": "各检测器详细诊断",
        "raw_evidence": "查看原始证据字段 (JSON)",
        "compare_intro": (
            "点击下方按钮，按当前左侧栏的压力参数统一打分对比 **{chain}** 链上全部 {n} 个预置金库，"
            "帮你直观对比「安全分 vs 实时 APY」的性价比。"
        ),
        "compare_btn": "对比 {chain} 全部 {n} 个预置金库",
        "compare_loading": "正在加载 {chain} 金库数据并计算六维分数...",
        "compare_scatter_title": "性价比象限图：综合安全分 vs 实时 APY（越往右上角越优）",
        "compare_col_name": "金库名称",
        "compare_col_asset": "存款币种",
        "compare_col_tvl": "TVL ($M)",
        "compare_col_apy": "实时 APY (%)",
        "compare_col_score": "综合安全分",
        "compare_col_grade": "评级",
        "compare_col_t3": "T3 抵押占比",
        "footer": "基于开源项目 [morpho-vault-counterfactuals](https://github.com/mkzung/morpho-vault-counterfactuals) 构建（已扩展白盒六维评分与六边形雷达图）。",
    },
    "en": {
        "page_title": "Morpho Vault Radar (Multi-Chain)",
        "title": "Morpho MetaMorpho - Collateral Look-Through & 6D Risk Scorecard",
        "caption": (
            "Pure-function counterfactual detectors + white-box 6-dimension risk scoring "
            "for Morpho V1 & V2 vaults on Ethereum, Base, and Arbitrum One. Adjust parameters in the sidebar."
        ),
        "tab_single": "Single Vault Analysis",
        "tab_compare": "{chain} Leaderboard ({n})",
        "source_header": "Network & Vault",
        "chain_select_label": "Network",
        "chain_select_help": "Select chain (Ethereum, Base, or Arbitrum One).",
        "vault_select_label": "Select Vault",
        "vault_select_help": "Curated Morpho V1 & V2 vaults on the selected chain, or choose custom address.",
        "vault_custom_option": "Custom vault address (0x...)",
        "vault_addr_label": "Custom vault address (0x...)",
        "vault_addr_help": "Paste any MetaMorpho V1 or V2 vault address on the selected chain.",
        "invalid_addr": "Please enter a valid EVM contract address (0x followed by 40 hex characters).",
        "sync_pending": "--",
        "vault_synced_at": "Updated",
        "current_vault_prefix": "Active vault",
        "contract_label": "Contract",
        "params_header": "Detector parameters",
        "oracle_drift": "Oracle drift (%)",
        "oracle_drift_help": "Simulated downside collateral price move while oracle stays frozen.",
        "collateral_shock": "Collateral shock (%)",
        "collateral_shock_help": "Single-block step shock applied to collateral price.",
        "top_n_exit": "Top-N depositor exit",
        "top_n_exit_help": "Simulate top-N depositors redeeming simultaneously.",
        "util_band": "Utilization band (%)",
        "util_band_help": "Curator target utilization ceiling before IRM steepens.",
        "gas_gwei": "Gas price (gwei)",
        "gas_gwei_help": "Assumed gas price used to estimate liquidation profitability.",
        "load_error": "Failed to load snapshot",
        "loading_vault": "Loading data for {vault} on {chain}...",
        "score_header": "Overall Risk Score & 6-Axis Hexagon Radar",
        "score_total": "Safety Score",
        "score_grade": "Risk Grade",
        "score_apy": "Live APY (Net APY)",
        "score_deductions": "White-box risk deductions & diagnostics",
        "score_formula": "View 6D weights & hard red-line caps",
        "score_formula_md": (
            "- **Weights**: Oracle Safety `20%` · Crash Buffer `15%` · Liquidity `20%` · "
            "LTV Margin `15%` · Collateral Quality `20%` · Diversification `10%`\n"
            "- **Collateral Tiers**: `T1 Blue-chip` (100) · `T2 Yield Derivatives` (78) · `T3 Pendle PT / RWA / Unknown` (52)\n"
            "- **Hard Caps**: Any market util > 100% caps score at `40`; oracle freeze bad debt > 5% caps at `60`; exit rationing > 50% caps at `65`."
        ),
        "metric_block": "Block",
        "metric_block_live": "Latest mainnet",
        "metric_assets": "Total assets",
        "metric_markets": "Markets",
        "metric_hhi": "HHI",
        "metric_hhi_help": "Herfindahl-Hirschman Index of depositor concentration (0 to 1).",
        "markets_header": "Underlying Collateral Markets",
        "markets_caption": "Breakdown of each Morpho Blue market the vault allocates liquidity to, with collateral risk tier.",
        "col_collateral": "Collateral",
        "col_tier": "Risk Tier",
        "tier_1": "T1 Blue-chip",
        "tier_2": "T2 Yield Deriv.",
        "tier_3": "T3 PT/RWA/Other",
        "col_market_id": "Market ID",
        "col_supply": "Total Supply",
        "col_borrow": "Total Borrowed",
        "col_idle": "Idle Liquidity",
        "col_util": "Utilization",
        "col_lltv": "LLTV",
        "col_cap": "Supply Cap",
        "risk_header": "Counterfactual risk",
        "sweep_header": "Sensitivity sweeps",
        "sweep_cascade": "Collateral cascade - % liquidatable vs shock",
        "sweep_oracle": "Oracle freeze - % bad debt vs drift",
        "chart_shock_x": "Collateral Drop (%)",
        "chart_drift_x": "Oracle Freeze Drop (%)",
        "chart_frac_y": "Risk Debt Fraction",
        "findings_header": "Per-detector findings",
        "raw_evidence": "Raw evidence (JSON)",
        "compare_intro": (
            "Score all {n} curated **{chain}** vaults under the current sidebar stress "
            "parameters to compare Safety Score vs Live APY."
        ),
        "compare_btn": "Compare All {n} {chain} Vaults",
        "compare_loading": "Loading {chain} vaults and computing 6D scores...",
        "compare_scatter_title": "Risk-Adjusted Yield: Safety Score vs Live APY (top-right is better)",
        "compare_col_name": "Vault",
        "compare_col_asset": "Asset",
        "compare_col_tvl": "TVL ($M)",
        "compare_col_apy": "Live APY (%)",
        "compare_col_score": "Safety Score",
        "compare_col_grade": "Grade",
        "compare_col_t3": "T3 Exposure",
        "footer": "Built with [morpho-vault-counterfactuals](https://github.com/mkzung/morpho-vault-counterfactuals).",
    },
}

DETECTOR_LABELS_ZH: dict[str, str] = {
    "OracleFreezeReplay": "预言机冻结坏账重演",
    "CollateralCascade": "抵押物暴跌连锁清算",
    "DepositorExitShock": "头部存户挤兑排期",
    "UtilizationInversion": "借贷利用率超限预警",
    "LiquidationLatency": "小额仓位清算延迟",
    "LTVDistributionStress": "临近清算线仓位压力",
}


@st.cache_resource
def _get_vault_cache() -> VaultLRUCache:
    """Process-wide 15-minute in-memory TTL + LRU vault cache (max 64 entries)."""
    return VaultLRUCache(ttl_seconds=900.0, max_entries=64)


def _load_vault_record(vault_address: str, *, chain_id: int = 1) -> VaultRecord:
    """Load vault record from the 15-minute LRU cache or fetch on demand."""
    cache = _get_vault_cache()
    norm = normalize_vault_address(vault_address)
    if norm is None:
        raise ValueError(f"Invalid EVM address: {vault_address}")
    return cache.get_or_fetch(norm, chain_id=chain_id)


def _get_symbol_map_for_snapshot(chain_id: int, snap: VaultSnapshot) -> dict[str, str]:
    """Return `{lowercase_address: symbol}` for a chain using in-memory token metadata cache."""
    merged = dict(KNOWN_COLLATERAL_SYMBOLS) if chain_id == 1 else {}
    missing = [
        m.collateral_token
        for m in snap.markets
        if m.collateral_token and m.collateral_token.lower() not in merged
    ]
    if missing:
        resolved = fetch_token_symbols(chain_id, missing)
        if resolved:
            merged.update(resolved)
    return merged


def _format_sync_time(ts: float | None, pending_text: str) -> str:
    if ts is None:
        return pending_text
    return datetime.fromtimestamp(ts).strftime("%H:%M:%S")


def format_collateral_label(addr: str, symbol_map: dict[str, str] | None = None) -> str:
    """Resolve collateral address to symbol + short address."""
    lookup = symbol_map if symbol_map is not None else KNOWN_COLLATERAL_SYMBOLS
    sym = lookup.get(addr.lower())
    short = f"{addr[:6]}...{addr[-4:]}" if len(addr) > 12 else addr
    return f"{sym} ({short})" if sym else short


def format_detector_zh(r: DetectorResult, snap: VaultSnapshot) -> str:
    """Produce a clear, human-readable Chinese explanation for a DetectorResult."""
    ev: dict[str, Any] = r.evidence
    dec = snap.loan_decimals
    sym = snap.loan_symbol

    if r.name == "OracleFreezeReplay":
        drift = ev.get("drift_pct", 0.0)
        n_pos = ev.get("bad_debt_positions", 0)
        frontier = ev.get("bad_debt_frontier_ltv", 0.952)
        lif = ev.get("bad_debt_lif", 0.05)
        bad_amt = humanize_amount(int(ev.get("bad_debt_assets", 0)), dec, sym)
        return (
            f"若预言机冻结期间抵押物实际下跌 **{drift:+.0%}**，将有 **{r.headline_metric:.1%}** "
            f"的存量债务（共 **{n_pos}** 个借款仓位，约 **{bad_amt}**）跌穿坏账红线"
            f"（在清算激励 LIF={lif:.0%} 下，LTV > {frontier:.3f}），"
            f"意味着即使预言机恢复更新，扣押的抵押物也不足以覆盖债务与清算激励，从而形成实质坏账。"
        )

    if r.name == "CollateralCascade":
        shock = ev.get("shock_pct", 0.0)
        liq_amt = humanize_amount(int(ev.get("liquidatable_debt_assets", 0)), dec, sym)
        gap_amt = humanize_amount(int(ev.get("liquidity_gap", 0)), dec, sym)
        return (
            f"若抵押物在单个区块内暴跌 **{shock:+.0%}**，将有 **{r.headline_metric:.1%}** "
            f"的债务（约 **{liq_amt}**）触发清算；受影响市场的流动性缺口（可清算债务减去池内闲置供给）"
            f"约为 **{gap_amt}**。"
        )

    if r.name == "DepositorExitShock":
        top_n = ev.get("top_n", 1)
        demand = humanize_amount(int(ev.get("exit_demand_loan_assets", 0)), dec, sym)
        idle = humanize_amount(int(ev.get("idle_supply_loan_assets", 0)), dec, sym)
        return (
            f"若前 **{top_n}** 大存户同时全部撤资，预计赎回需求约为 **{demand}**，"
            f"而底层各市场当前未借出的闲置流动性合计约 **{idle}** -> "
            f"将有 **{r.headline_metric:.1%}** 的赎回请求被迫进入提现队列排期，需等待借款人还款。"
        )

    if r.name == "UtilizationInversion":
        target = ev.get("target_util_max", 0.92)
        breached = ev.get("breached_markets", [])
        total_m = len(snap.markets)
        return (
            f"当前共有 **{len(breached)} / {total_m}** 个底层市场超过 **{target:.0%}** "
            f"的利用率警戒线。一旦超过该区间，利率模型（IRM）会急剧飙升，存户提现与挤兑压力会叠加放大。"
        )

    if r.name == "LiquidationLatency":
        gas = ev.get("gas_price_gwei", 30.0)
        eth_p = ev.get("eth_price_usd", 3500.0)
        cost = ev.get("cost_per_liquidation_usd", 0.0)
        n_pos = ev.get("unprofitable_positions", 0)
        lif = ev.get("lif", 0.05)
        return (
            f"在 Gas = **{gas:.0f} gwei**、ETH = **${eth_p:,.0f}** 的假设下，"
            f"单次清算链上成本约为 **${cost:.2f}**；当前有 **{r.headline_metric:.1%}** 的债务"
            f"（共 **{n_pos}** 个小额仓位）其清算收益（债务 × {lif:.0%}）低于 Gas 成本，"
            f"在剧烈波动窗口期容易无人清算并演变为坏账。"
        )

    if r.name == "LTVDistributionStress":
        n_pos = ev.get("n_positions", 0)
        if n_pos == 0:
            return "当前快照中未捕获到有效借款仓位，因此 LTV 分布风险读数为 0%。"
        top5 = ev.get("top_5pct_ltv_avg", 0.0)
        median = ev.get("median_ltv", 0.0)
        return (
            f"当前共有 **{r.headline_metric:.1%}** 的存量债务距离各市场清算线（LLTV）不足 5 个百分点。"
            f"高杠杆前 5% 仓位的平均 LTV 为 **{top5:.2%}**（中位数 LTV 为 **{median:.2%}**，共分析 {n_pos} 个仓位），"
            f"轻微的预言机价格下挫即可将这部分仓位推入清算。"
        )

    return r.interpretation


def _render_sweep_chart(
    points: list[float],
    values: list[float],
    x_title: str,
    y_title: str,
) -> alt.Chart:
    """Render an ascending numeric-axis sensitivity curve with percentage formatting."""
    df = pd.DataFrame(
        {
            "drop_pct": [round(abs(p) * 100) for p in points],
            "shock_label": [f"{p:+.0%}" for p in points],
            "frac": values,
        }
    )
    return (
        alt.Chart(df)
        .mark_line(point=True)
        .encode(
            x=alt.X(
                "drop_pct:Q",
                title=x_title,
                axis=alt.Axis(
                    values=df["drop_pct"].tolist(),
                    labelExpr="datum.value + '%'",
                ),
            ),
            y=alt.Y(
                "frac:Q",
                title=y_title,
                axis=alt.Axis(format=".0%"),
            ),
            tooltip=[
                alt.Tooltip("shock_label:N", title=x_title),
                alt.Tooltip("frac:Q", title=y_title, format=".2%"),
            ],
        )
        .properties(height=300)
    )


if "ui_lang" not in st.session_state:
    qp_lang = st.query_params.get("lang")
    st.session_state["ui_lang"] = "en" if qp_lang == "en" else "zh"

lang: str = st.session_state["ui_lang"]
t = TEXT[lang]

st.set_page_config(
    page_title=t["page_title"],
    page_icon="🔍",
    layout="wide",
)


def _set_ui_lang(target: str) -> None:
    st.session_state["ui_lang"] = target


def _mount_main_menu_lang_switcher(current_lang: str) -> None:
    """Inject a 中文 / English language switcher into Streamlit's top-right ⋮ menu."""
    st.markdown(
        """
        <style>
        .st-key-ui_lang_hidden_box {
            position: fixed !important;
            left: -9999px !important;
            top: -9999px !important;
            width: 1px !important;
            height: 1px !important;
            overflow: hidden !important;
            opacity: 0 !important;
            pointer-events: none !important;
            margin: 0 !important;
            padding: 0 !important;
        }
        /* Hide Deploy button in top-right toolbar */
        [data-testid="stAppDeployButton"] {
            display: none !important;
        }
        /* Keep ONLY language switcher and theme switcher inside top-right ⋮ menu */
        [data-testid="stMainMenuList"] > :not([data-mvcf-lang-group="true"]):not([data-mvcf-lang-divider="true"]):not([data-testid="stThemeSwitcher"]) {
            display: none !important;
        }
        /* Hide "Made with Streamlit" footer inside top-right ⋮ menu */
        [data-testid="stMainMenuPopover"] > div > :not([data-testid="stMainMenuList"]) {
            display: none !important;
        }
        </style>
        """,
        unsafe_allow_html=True,
    )
    with st.container(key="ui_lang_hidden_box"):
        st.button("中文", key="ui_lang_btn_zh", on_click=_set_ui_lang, args=("zh",))
        st.button("English", key="ui_lang_btn_en", on_click=_set_ui_lang, args=("en",))
        js_code = (
            """
            <script>
            (function() {
              const win = window.parent;
              const doc = win.document;
              win.__mvcfCurrentLang = "__LANG__";

              function triggerLang(target) {
                const menuBtn = doc.querySelector('[data-testid="stMainMenuButton"]');
                if (menuBtn && menuBtn.getAttribute("aria-expanded") === "true") {
                  menuBtn.click();
                }
                if (target === win.__mvcfCurrentLang) return;
                setTimeout(function() {
                  const btn = doc.querySelector(".st-key-ui_lang_btn_" + target + " button");
                  if (btn) btn.click();
                }, 0);
              }

              function injectIntoMainMenu() {
                const list = doc.querySelector('[data-testid="stMainMenuList"]');
                if (!list) return;

                let group = list.querySelector('[data-mvcf-lang-group="true"]');
                const activeLang = win.__mvcfCurrentLang || "zh";

                if (group && group.getAttribute("data-mvcf-rendered-lang") === activeLang) {
                  return;
                }

                if (!group) {
                  group = doc.createElement("div");
                  group.setAttribute("data-mvcf-lang-group", "true");
                  group.setAttribute("role", "group");
                  group.setAttribute("aria-label", "Language");
                  group.style.cssText =
                    "display:flex;flex-direction:column;gap:4px;padding:2px 0;";

                  const title = doc.createElement("div");
                  title.setAttribute("data-mvcf-lang-title", "true");
                  title.style.cssText =
                    "font-size:12px;opacity:0.65;padding:0 8px;user-select:none;";

                  const row = doc.createElement("div");
                  row.style.cssText =
                    "display:flex;flex-direction:row;gap:4px;width:100%;";

                  ["zh", "en"].forEach(function(code) {
                    const btn = doc.createElement("button");
                    btn.type = "button";
                    btn.setAttribute("role", "menuitemradio");
                    btn.setAttribute("data-mvcf-lang-opt", code);
                    btn.textContent = code === "zh" ? "中文" : "English";
                    btn.style.cssText =
                      "flex:1;padding:6px 10px;border:none;border-radius:6px;cursor:pointer;" +
                      "font-size:14px;color:inherit;transition:background-color 0.15s ease;";
                    btn.addEventListener("mouseenter", function() {
                      if (win.__mvcfCurrentLang !== code) {
                        btn.style.backgroundColor = "rgba(128,128,128,0.12)";
                      }
                    });
                    btn.addEventListener("mouseleave", function() {
                      btn.style.backgroundColor =
                        win.__mvcfCurrentLang === code ? "rgba(128,128,128,0.22)" : "transparent";
                    });
                    btn.addEventListener("click", function(e) {
                      e.preventDefault();
                      e.stopPropagation();
                      triggerLang(code);
                    });
                    row.appendChild(btn);
                  });

                  group.appendChild(title);
                  group.appendChild(row);

                  const divider = doc.createElement("div");
                  divider.setAttribute("role", "separator");
                  divider.setAttribute("aria-hidden", "true");
                  divider.setAttribute("data-mvcf-lang-divider", "true");
                  divider.style.cssText =
                    "height:1px;background:rgba(128,128,128,0.2);margin:4px 0;";

                  list.insertBefore(divider, list.firstChild);
                  list.insertBefore(group, divider);
                }

                group.setAttribute("data-mvcf-rendered-lang", activeLang);
                const titleEl = group.querySelector('[data-mvcf-lang-title="true"]');
                const desiredTitle =
                  activeLang === "zh" ? "界面语言 / Language" : "Language / 界面语言";
                if (titleEl && titleEl.textContent !== desiredTitle) {
                  titleEl.textContent = desiredTitle;
                }
                group.querySelectorAll("[data-mvcf-lang-opt]").forEach(function(btn) {
                  const code = btn.getAttribute("data-mvcf-lang-opt");
                  const isActive = code === activeLang;
                  btn.setAttribute("aria-checked", isActive ? "true" : "false");
                  btn.style.fontWeight = isActive ? "600" : "400";
                  btn.style.backgroundColor = isActive
                    ? "rgba(128,128,128,0.22)"
                    : "transparent";
                });
              }

              if (win.__mvcfLangObserver) {
                win.__mvcfLangObserver.disconnect();
              }
              win.__mvcfLangObserver = new MutationObserver(function() {
                injectIntoMainMenu();
              });
              win.__mvcfLangObserver.observe(doc.body, { childList: true, subtree: true });
              injectIntoMainMenu();
            })();
            </script>
            """.replace("__LANG__", current_lang)
        )
        if hasattr(st, "iframe"):
            st.iframe(js_code, height=1)
        else:
            import streamlit.components.v1 as components

            components.html(js_code, height=0)


_mount_main_menu_lang_switcher(lang)

selected_preset: dict[str, str] | None = None
active_vault_addr = ""

st.title(t["title"])
st.caption(t["caption"])

# -- Sidebar: network + curated vaults + parameters --
with st.sidebar:
    st.header(t["source_header"])

    selected_chain_id: int = st.selectbox(
        t["chain_select_label"],
        options=[c["chain_id"] for c in CHAIN_CONFIGS],
        format_func=lambda cid: (
            CHAIN_BY_ID[cid]["label_zh"] if lang == "zh" else CHAIN_BY_ID[cid]["label_en"]
        ),
        index=0,
        help=t["chain_select_help"],
        key="selected_chain_id",
    )
    chain_cfg = CHAIN_BY_ID[selected_chain_id]
    chain_display_name = chain_cfg["label_zh"] if lang == "zh" else chain_cfg["label_en"]
    chain_vaults = PRESET_VAULTS_BY_CHAIN[selected_chain_id]

    preset_labels: dict[str, dict[str, str]] = {}
    for v in chain_vaults:
        tag = v["tag_zh"] if lang == "zh" else v["tag_en"]
        display = f"{v['name']} · {tag}"
        preset_labels[display] = v

    vault_options = [*preset_labels.keys(), t["vault_custom_option"]]
    picked_label = st.selectbox(
        t["vault_select_label"],
        vault_options,
        index=0,
        help=t["vault_select_help"],
        key=f"vault_select_{selected_chain_id}",
    )

    if picked_label == t["vault_custom_option"]:
        active_vault_addr = st.text_input(
            t["vault_addr_label"],
            value=chain_vaults[0]["address"],
            help=t["vault_addr_help"],
            key=f"custom_addr_{selected_chain_id}",
        ).strip()
    else:
        selected_preset = preset_labels[picked_label]
        active_vault_addr = selected_preset["address"]

    normalized_vault_addr = normalize_vault_address(active_vault_addr)

    st.divider()
    st.header(t["params_header"])
    oracle_drift = st.slider(
        t["oracle_drift"], -30, -1, -10, help=t["oracle_drift_help"]
    ) / 100
    collateral_shock = st.slider(
        t["collateral_shock"], -50, -1, -20, help=t["collateral_shock_help"]
    ) / 100
    top_n_exit = st.slider(
        t["top_n_exit"], 1, 5, 1, help=t["top_n_exit_help"]
    )
    util_band = st.slider(
        t["util_band"], 80, 99, 92, help=t["util_band_help"]
    ) / 100
    gas_gwei = st.slider(
        t["gas_gwei"],
        1,
        200,
        int(chain_cfg["default_gas_gwei"]),
        help=t["gas_gwei_help"],
        key=f"gas_gwei_{selected_chain_id}",
    )

tab_compare_label = t["tab_compare"].format(
    chain=chain_display_name, n=len(chain_vaults)
)
tab_single, tab_compare = st.tabs([t["tab_single"], tab_compare_label])

# ==================== TAB 1: SINGLE VAULT ANALYSIS ====================
with tab_single:
    if normalized_vault_addr is None:
        st.error(t["invalid_addr"])
        st.stop()

    vault_display_name = (
        selected_preset["name"]
        if selected_preset is not None
        else f"{normalized_vault_addr[:6]}...{normalized_vault_addr[-4:]}"
    )
    cache = _get_vault_cache()
    cached_record = cache.get_cached(normalized_vault_addr, chain_id=selected_chain_id)

    try:
        if cached_record is not None:
            record = cached_record
            snap = record.snapshot
            apy_meta = record.apy_meta
            active_symbol_map = _get_symbol_map_for_snapshot(selected_chain_id, snap)
        else:
            loading_msg = t["loading_vault"].format(
                chain=chain_display_name, vault=vault_display_name
            )
            with st.spinner(loading_msg, show_time=True):
                record = _load_vault_record(normalized_vault_addr, chain_id=selected_chain_id)
                snap = record.snapshot
                apy_meta = record.apy_meta
                active_symbol_map = _get_symbol_map_for_snapshot(selected_chain_id, snap)
    except Exception as e:
        st.error(f"{t['load_error']}: {e}")
        st.stop()

    if selected_preset is not None:
        desc = selected_preset["desc_zh"] if lang == "zh" else selected_preset["desc_en"]
        addr = selected_preset["address"]
        synced_str = _format_sync_time(record.fetched_at, t["sync_pending"])
        morpho_link = chain_cfg["morpho_url"].format(address=addr)
        explorer_link = chain_cfg["explorer_url"].format(address=addr)
        explorer_name = chain_cfg["explorer_name"]
        st.info(
            f"**{t['current_vault_prefix']}：{selected_preset['name']}**（`{chain_display_name}` · `{selected_preset['asset']}`）"
            f" — {desc}\n\n"
            f"{t['contract_label']}：`{addr}` · "
            f"{t['vault_synced_at']}：`{synced_str}` · "
            f"[Morpho]({morpho_link}) · "
            f"[{explorer_name}]({explorer_link})"
        )

    results = run_all_detectors(
        snap,
        oracle_drift=oracle_drift,
        collateral_shock=collateral_shock,
        top_n_exit=top_n_exit,
        util_band=util_band,
        gas_gwei=gas_gwei,
    )
    scorecard = compute_vault_scorecard(snap, results, active_symbol_map)

    # -- Scorecard + Hexagon Radar Chart (2 columns; compact info popover icon on radar's right) --
    st.subheader(t["score_header"])
    left_col, right_col = st.columns([1.05, 1.25], gap="large")

    with left_col:
        s1, s2, s3 = st.columns(3)
        s1.metric(t["score_total"], f"{scorecard.total_score:.1f} / 100")
        grade_text = scorecard.grade_label_zh if lang == "zh" else scorecard.grade_label_en
        s2.metric(
            t["score_grade"],
            f"{scorecard.grade} 级" if lang == "zh" else f"Grade {scorecard.grade}",
            help=grade_text,
        )
        live_apy = apy_meta.get("apy")
        live_net_apy = apy_meta.get("net_apy")
        if live_apy is not None:
            apy_str = f"{live_apy * 100:.2f}%"
            if live_net_apy is not None and abs(live_net_apy - live_apy) >= 1e-4:
                apy_str += f" ({live_net_apy * 100:.2f}%)"
        else:
            apy_str = "N/A"
        s3.metric(t["score_apy"], apy_str)

        st.markdown(
            f'<div style="padding:10px 14px;border-radius:8px;border-left:5px solid {scorecard.grade_color};'
            f'background:rgba(148,163,184,0.10);margin:6px 0 12px 0;">'
            f'<b>{scorecard.grade} · {grade_text}</b>'
            f'{"（已触发红线封顶，原始加权分 " + f"{scorecard.raw_weighted_score:.1f}" + "）" if scorecard.caps_triggered_zh and lang == "zh" else ""}'
            f'</div>',
            unsafe_allow_html=True,
        )

        # Six-dimension score breakdown bars
        for meta in DIMENSION_META:
            dim_label = meta["label_zh"] if lang == "zh" else meta["label_en"]
            dim_score = scorecard.dimensions[meta["key"]]
            weight_pct = int(meta["weight"] * 100)
            st.progress(
                min(100, max(0, int(round(dim_score)))),
                text=f"{dim_label}（权重 {weight_pct}%）：{dim_score:.0f} / 100"
                if lang == "zh"
                else f"{dim_label} ({weight_pct}%): {dim_score:.0f} / 100",
            )

    with right_col:
        radar_col, icon_col = st.columns([0.92, 0.08], gap="small")
        with radar_col:
            radar_svg = build_hexagon_radar_svg(scorecard, lang=lang)
            st.markdown(radar_svg, unsafe_allow_html=True)
        with icon_col:
            with st.popover("", icon=":material/help:", type="tertiary", help=t["score_formula"]):
                if lang == "zh":
                    st.markdown(
                        "**📐 六维权重与红线封顶规则**\n\n"
                        "**1. 六维权重（满分 100）**\n"
                        "- 抗预言机穿仓：`20%`\n"
                        "- 流动性与抗挤兑：`20%`\n"
                        "- 底层抵押物品质：`20%`\n"
                        "- 抗暴跌清算：`15%`\n"
                        "- 借款人安全垫：`15%`\n"
                        "- 存户分散度：`10%`\n\n"
                        "**2. 抵押物分层基准**\n"
                        "- `T1 蓝筹 (100)`：ETH / BTC / 主流稳定币 / 黄金\n"
                        "- `T2 衍生 (78)`：USDe / sUSDe / syrupUSDC 等\n"
                        "- `T3 套娃/RWA (52)`：Pendle PT / 美股代币 / 未知合约\n\n"
                        "**3. 一票否决红线（封顶）**\n"
                        "- 任一市场利用率 > 100% → **≤ 40 分**\n"
                        "- 预言机冻结坏账 > 5% → **≤ 60 分**\n"
                        "- 大户撤资排期 > 50% → **≤ 65 分**"
                    )
                else:
                    st.markdown(
                        "**📐 6D Weights & Hard Red-Line Caps**\n\n"
                        "**1. Dimension Weights**\n"
                        "- Oracle Safety `20%` · Liquidity `20%` · Collateral `20%`\n"
                        "- Crash Buffer `15%` · LTV Margin `15%` · Diversification `10%`\n\n"
                        "**2. Collateral Tiers**\n"
                        "- `T1 (100)`: Blue-chip ETH/BTC/Majors\n"
                        "- `T2 (78)`: Yield-bearing derivatives\n"
                        "- `T3 (52)`: Pendle PT / RWA / Unknown\n\n"
                        "**3. Hard Red-Line Caps**\n"
                        "- Market util > 100% → **cap 40**\n"
                        "- Oracle bad debt > 5% → **cap 60**\n"
                        "- Exit rationing > 50% → **cap 65**"
                    )

    # -- Prominent full-width White-Box Deduction & Risk Diagnostics Card --
    caps = scorecard.caps_triggered_zh if lang == "zh" else scorecard.caps_triggered_en
    notes = scorecard.notes_zh if lang == "zh" else scorecard.notes_en
    has_cap = bool(caps)
    diag_border = "#dc2626" if has_cap else scorecard.grade_color
    diag_bg = (
        "rgba(220,38,38,0.09)"
        if has_cap
        else ("rgba(22,163,74,0.08)" if scorecard.total_score >= 85 else "rgba(217,119,6,0.09)")
    )
    cap_items_html = "".join(
        f'<div style="padding:7px 11px;margin:6px 0;border-radius:6px;background:rgba(220,38,38,0.14);'
        f'color:#dc2626;font-weight:700;">🚨 {c}</div>'
        for c in caps
    )
    note_items_html = "".join(
        f'<li style="margin:5px 0;font-size:14px;">{n}</li>'
        for n in notes
    )
    diag_subtitle = (
        f"综合评分 {scorecard.total_score:.1f} / 100 · {scorecard.grade} 级（{grade_text}）"
        if lang == "zh"
        else f"Score {scorecard.total_score:.1f} / 100 · Grade {scorecard.grade} ({grade_text})"
    )
    st.markdown(
        f'<div style="margin-top:12px;padding:16px 20px;border-radius:12px;'
        f'border:1.5px solid {diag_border};border-left:6px solid {diag_border};'
        f'background:{diag_bg};">'
        f'<div style="display:flex;justify-content:space-between;align-items:center;'
        f'flex-wrap:wrap;gap:8px;margin-bottom:8px;">'
        f'<span style="font-size:16px;font-weight:700;">🩺 {t["score_deductions"]}</span>'
        f'<span style="font-size:13px;font-weight:700;padding:3px 10px;border-radius:999px;'
        f'background:{diag_border};color:#ffffff;">{diag_subtitle}</span>'
        f'</div>'
        f'{cap_items_html}'
        f'<ul style="margin:6px 0 0 20px;padding:0;line-height:1.7;">{note_items_html}</ul>'
        f'</div>',
        unsafe_allow_html=True,
    )

    st.divider()

    # -- Snapshot summary KPIs --
    block_display = f"{snap.block:,}" if snap.block > 0 else t["metric_block_live"]
    assets_display = (
        humanize_amount(snap.total_assets, snap.loan_decimals, snap.loan_symbol)
        if snap.loan_decimals > 0
        else f"{snap.total_assets:,}"
    )

    col1, col2, col3, col4 = st.columns(4)
    col1.metric(t["metric_block"], block_display)
    col2.metric(t["metric_assets"], assets_display)
    col3.metric(t["metric_markets"], len(snap.markets))
    col4.metric(t["metric_hhi"], f"{snap.hhi:.3f}", help=t["metric_hhi_help"])

    # -- Underlying collateral markets look-through table --
    if snap.markets:
        st.subheader(t["markets_header"])
        st.caption(t["markets_caption"])
        tier_labels = {1: t["tier_1"], 2: t["tier_2"], 3: t["tier_3"]}
        market_rows = []
        for m in sorted(snap.markets, key=lambda x: x.total_supply_assets, reverse=True):
            idle = max(0, m.total_supply_assets - m.total_borrow_assets)
            util_str = "∞" if m.utilization == float("inf") else f"{m.utilization:.1%}"
            sym = active_symbol_map.get(m.collateral_token.lower())
            tier = classify_collateral_tier(sym)
            market_rows.append(
                {
                    t["col_collateral"]: format_collateral_label(
                        m.collateral_token, active_symbol_map
                    ),
                    t["col_tier"]: tier_labels[tier],
                    t["col_market_id"]: f"{m.market_id[:10]}...{m.market_id[-6:]}"
                    if len(m.market_id) > 18
                    else m.market_id,
                    t["col_supply"]: humanize_amount(
                        m.total_supply_assets, snap.loan_decimals, snap.loan_symbol
                    ),
                    t["col_borrow"]: humanize_amount(
                        m.total_borrow_assets, snap.loan_decimals, snap.loan_symbol
                    ),
                    t["col_idle"]: humanize_amount(idle, snap.loan_decimals, snap.loan_symbol),
                    t["col_util"]: util_str,
                    t["col_lltv"]: f"{m.lltv:.1%}",
                    t["col_cap"]: humanize_amount(
                        m.supply_cap, snap.loan_decimals, snap.loan_symbol
                    ),
                }
            )
        st.dataframe(pd.DataFrame(market_rows), width="stretch", hide_index=True)

    # -- 6 Detector KPI cards --
    st.subheader(t["risk_header"])
    cols = st.columns(3)
    for i, r in enumerate(results):
        label = DETECTOR_LABELS_ZH.get(r.name, r.name) if lang == "zh" else r.name
        explanation = format_detector_zh(r, snap) if lang == "zh" else r.interpretation
        with cols[i % 3]:
            st.metric(label, f"{r.headline_metric:.1%}", help=explanation)

    # -- Sweep charts --
    st.subheader(t["sweep_header"])
    c1, c2 = st.columns(2)
    with c1:
        st.markdown(f"**{t['sweep_cascade']}**")
        shocks = [-0.02, -0.05, -0.10, -0.15, -0.20, -0.25, -0.30, -0.40, -0.50]
        cascade_vals = [CollateralCascade(shock_pct=s).run(snap).headline_metric for s in shocks]
        st.altair_chart(
            _render_sweep_chart(shocks, cascade_vals, t["chart_shock_x"], t["chart_frac_y"]),
            width="stretch",
        )
    with c2:
        st.markdown(f"**{t['sweep_oracle']}**")
        drifts = [-0.02, -0.05, -0.10, -0.15, -0.20, -0.25]
        oracle_vals = [OracleFreezeReplay(drift_pct=d).run(snap).headline_metric for d in drifts]
        st.altair_chart(
            _render_sweep_chart(drifts, oracle_vals, t["chart_drift_x"], t["chart_frac_y"]),
            width="stretch",
        )

    # -- Per-detector deep-dive --
    st.subheader(t["findings_header"])
    for r in results:
        label = (
            f"{DETECTOR_LABELS_ZH.get(r.name, r.name)} ({r.name})"
            if lang == "zh"
            else r.name
        )
        explanation = format_detector_zh(r, snap) if lang == "zh" else r.interpretation
        with st.expander(f"{label} — {r.headline_metric:.1%}"):
            st.markdown(explanation)
            if lang == "zh":
                st.caption(f"English raw summary: {r.interpretation}")
            with st.container():
                st.caption(t["raw_evidence"])
                st.json(r.evidence)

# ==================== TAB 2: CHAIN VAULT LEADERBOARD ====================
with tab_compare:
    st.markdown(
        t["compare_intro"].format(chain=chain_display_name, n=len(chain_vaults))
    )
    lb_state_key = f"leaderboard_loaded_{selected_chain_id}"
    run_compare = st.button(
        t["compare_btn"].format(chain=chain_display_name, n=len(chain_vaults)),
        type="primary",
        key=f"compare_btn_{selected_chain_id}",
    )
    if run_compare:
        st.session_state[lb_state_key] = True

    if st.session_state.get(lb_state_key):
        rows: list[dict[str, Any]] = []
        loading_txt = t["compare_loading"].format(chain=chain_display_name)
        progress = st.progress(0, text=loading_txt)
        with st.spinner(loading_txt, show_time=True):
            for idx, v in enumerate(chain_vaults):
                progress.progress(
                    idx / len(chain_vaults),
                    text=f"{loading_txt} ({idx + 1}/{len(chain_vaults)} · {v['name']})",
                )
                try:
                    v_addr = normalize_vault_address(v["address"])
                    assert v_addr is not None
                    v_rec = _load_vault_record(v_addr, chain_id=selected_chain_id)
                    v_snap = v_rec.snapshot
                    v_apy = v_rec.apy_meta
                    v_sym_map = _get_symbol_map_for_snapshot(selected_chain_id, v_snap)
                    v_res = run_all_detectors(
                        v_snap,
                        oracle_drift=oracle_drift,
                        collateral_shock=collateral_shock,
                        top_n_exit=top_n_exit,
                        util_band=util_band,
                        gas_gwei=gas_gwei,
                    )
                    v_sc = compute_vault_scorecard(v_snap, v_res, v_sym_map)
                    apy_pct = round((v_apy.get("apy") or 0.0) * 100, 2)
                    tvl_m = round((v_apy.get("tvl_usd") or 0.0) / 1e6, 2)
                    row: dict[str, Any] = {
                        t["compare_col_name"]: v["name"],
                        t["compare_col_asset"]: v["asset"],
                        t["compare_col_tvl"]: tvl_m,
                        t["compare_col_apy"]: apy_pct,
                        t["compare_col_score"]: v_sc.total_score,
                        t["compare_col_grade"]: v_sc.grade,
                        t["compare_col_t3"]: f"{v_sc.tier_mix[3]:.0%}",
                    }
                    for meta in DIMENSION_META:
                        dim_col = meta["label_zh"] if lang == "zh" else meta["label_en"]
                        row[dim_col] = round(v_sc.dimensions[meta["key"]], 0)
                    rows.append(row)
                except Exception as exc:  # noqa: BLE001
                    st.warning(f"{v['name']}: {exc}")
        progress.empty()

        if rows:
            df_cmp = pd.DataFrame(rows).sort_values(by=t["compare_col_score"], ascending=False)
            st.dataframe(df_cmp, width="stretch", hide_index=True)

            st.markdown(f"**{t['compare_scatter_title']}**")
            scatter = (
                alt.Chart(df_cmp)
                .mark_circle(size=160)
                .encode(
                    x=alt.X(
                        f"{t['compare_col_score']}:Q",
                        scale=alt.Scale(domain=[30, 102]),
                        title=t["compare_col_score"],
                    ),
                    y=alt.Y(
                        f"{t['compare_col_apy']}:Q",
                        title=t["compare_col_apy"],
                    ),
                    color=alt.Color(
                        f"{t['compare_col_grade']}:N",
                        scale=alt.Scale(
                            domain=["A", "B", "C", "D"],
                            range=["#16a34a", "#2563eb", "#d97706", "#dc2626"],
                        ),
                    ),
                    tooltip=[
                        t["compare_col_name"],
                        t["compare_col_asset"],
                        t["compare_col_tvl"],
                        t["compare_col_apy"],
                        t["compare_col_score"],
                        t["compare_col_grade"],
                        t["compare_col_t3"],
                    ],
                )
                .properties(height=360)
            )
            labels = scatter.mark_text(align="left", dx=10, dy=-4, fontSize=12).encode(
                text=t["compare_col_name"]
            )
            st.altair_chart(scatter + labels, width="stretch")

st.caption(t["footer"])
