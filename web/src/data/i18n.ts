import type { DetectorName, Lang } from "../engine/types";

export const DETECTOR_LABELS_ZH: Record<DetectorName, string> = {
  OracleFreezeReplay: "预言机冻结坏账重演",
  CollateralCascade: "抵押物暴跌连锁清算",
  DepositorExitShock: "头部存户挤兑排期",
  UtilizationInversion: "借贷利用率超限预警",
  LiquidationLatency: "小额仓位清算延迟",
  LTVDistributionStress: "临近清算线仓位压力",
};

export interface UIText {
  title: string;
  subtitle: string;
  tabSingle: string;
  tabCompare: (chain: string, n: number) => string;
  networkVaultHeader: string;
  networkLabel: string;
  vaultLabel: string;
  customOption: string;
  customPlaceholder: string;
  customAnalyzeBtn: string;
  invalidAddr: string;
  paramsHeader: string;
  oracleDrift: string;
  oracleDriftHelp: string;
  collateralShock: string;
  collateralShockHelp: string;
  topNExit: string;
  topNExitHelp: string;
  utilBand: string;
  utilBandHelp: string;
  gasGwei: string;
  gasGweiHelp: string;
  loadingVault: (chain: string, vault: string) => string;
  loadError: string;
  retryBtn: string;
  activeVaultPrefix: string;
  contractLabel: string;
  updatedLabel: string;
  scoreHeader: string;
  safetyScore: string;
  riskGrade: string;
  liveApy: string;
  tvlLabel: string;
  deductionsTitle: string;
  rulesTitle: string;
  metricBlock: string;
  metricAssets: string;
  metricMarkets: string;
  metricHhi: string;
  metricHhiHelp: string;
  marketsHeader: string;
  marketsCaption: string;
  colCollateral: string;
  colTier: string;
  tier1: string;
  tier2: string;
  tier3: string;
  colMarketId: string;
  colSupply: string;
  colBorrow: string;
  colIdle: string;
  colUtil: string;
  colLltv: string;
  colCap: string;
  riskHeader: string;
  sweepHeader: string;
  sweepCascade: string;
  sweepOracle: string;
  chartShockX: string;
  chartDriftX: string;
  chartFracY: string;
  findingsHeader: string;
  rawEvidence: string;
  compareIntro: (chain: string, n: number) => string;
  compareBtn: (chain: string, n: number) => string;
  compareLoading: (chain: string) => string;
  compareScatterTitle: string;
  compareColName: string;
  compareColAsset: string;
  compareColTvl: string;
  compareColApy: string;
  compareColScore: string;
  compareColGrade: string;
  compareColT3: string;
  menuLang: string;
  menuTheme: string;
  themeSystem: string;
  themeLight: string;
  themeDark: string;
  footer: string;
}

export const TEXT: Record<Lang, UIText> = {
  zh: {
    title: "Morpho Vault Radar",
    subtitle: "多链抵押物穿透 · 反事实压力测试 · 白盒六维风险评分（纯前端本地计算，零私钥）",
    tabSingle: "单金库深度体检",
    tabCompare: (chain, n) => `${chain} 横向对比榜 (${n})`,
    networkVaultHeader: "网络与金库",
    networkLabel: "选择网络",
    vaultLabel: "选择金库",
    customOption: "自定义合约地址 (0x...)",
    customPlaceholder: "输入任意 V1 / V2 金库合约地址 0x...",
    customAnalyzeBtn: "查询金库",
    invalidAddr: "请输入合法的 EVM 合约地址（以 0x 开头的 40 位十六进制字符）。",
    paramsHeader: "压力测试参数",
    oracleDrift: "预言机冻结跌幅 (%)",
    oracleDriftHelp: "假设预言机卡死不更新期间，真实抵押物价格下跌的幅度。",
    collateralShock: "单区块暴跌幅度 (%)",
    collateralShockHelp: "模拟极端行情下抵押品价格瞬间跳水的百分比。",
    topNExit: "前 N 大存户同时赎回",
    topNExitHelp: "模拟排名前 N 的巨鲸存户同时撤资，检验金库是否会出现提现排期。",
    utilBand: "借贷利用率警戒线 (%)",
    utilBandHelp: "超过该利用率后，利率曲线进入陡峭区间，挤兑和提现风险迅速放大。",
    gasGwei: "链上 Gas 价格 (gwei)",
    gasGweiHelp: "用于估算清算人执行一次清算的链上成本，判断小额仓位是否滞留。",
    loadingVault: (chain, vault) => `正在加载 ${chain} ·「${vault}」数据中，请稍候...`,
    loadError: "数据加载失败",
    retryBtn: "重试加载",
    activeVaultPrefix: "当前金库",
    contractLabel: "合约地址",
    updatedLabel: "数据更新时间",
    scoreHeader: "综合安全评分与六边形六维图",
    safetyScore: "综合安全分",
    riskGrade: "风险评级",
    liveApy: "实时 APY（净 APY）",
    tvlLabel: "金库 TVL",
    deductionsTitle: "白盒扣分与风险诊断",
    rulesTitle: "六维权重与红线封顶规则",
    metricBlock: "区块高度",
    metricAssets: "金库总资产",
    metricMarkets: "底层抵押市场数",
    metricHhi: "存户集中度 (HHI)",
    metricHhiHelp: "赫芬达尔指数（0~1），越接近 1 代表资金越集中在少数巨鲸手中。",
    marketsHeader: "底层抵押市场穿透一览",
    marketsCaption: "展示该金库将资金实际分配到了哪些抵押品市场、所属风险分层，以及各市场利用率与清算红线（LLTV）。",
    colCollateral: "底层抵押物",
    colTier: "风险分层",
    tier1: "T1 蓝筹",
    tier2: "T2 生息衍生",
    tier3: "T3 套娃/RWA/未知",
    colMarketId: "市场 ID",
    colSupply: "市场总供给",
    colBorrow: "已借出规模",
    colIdle: "可用闲置流动性",
    colUtil: "利用率",
    colLltv: "清算线 (LLTV)",
    colCap: "金库供给上限",
    riskHeader: "六大反事实风险指标",
    sweepHeader: "敏感性压力曲线",
    sweepCascade: "抵押物连锁清算 — 不同跌幅下的可清算债务占比",
    sweepOracle: "预言机冻结 — 不同偏移幅度下的坏账占比",
    chartShockX: "抵押物下跌幅度",
    chartDriftX: "预言机冻结下跌幅度",
    chartFracY: "风险债务占比",
    findingsHeader: "各检测器详细诊断",
    rawEvidence: "查看原始证据字段 (JSON)",
    compareIntro: (chain, n) =>
      `按当前左侧栏的压力参数统一打分对比 ${chain} 链上全部 ${n} 个预置金库，直观对比「综合安全分 vs 实时 APY」性价比（点击散点可直接跳转体检）。`,
    compareBtn: (chain, n) => `加载并对比 ${chain} 全部 ${n} 个预置金库`,
    compareLoading: (chain) => `正在加载 ${chain} 预置金库并计算六维分数...`,
    compareScatterTitle: "性价比象限图：综合安全分 vs 实时 APY（越往右上角越优）",
    compareColName: "金库名称",
    compareColAsset: "存款币种",
    compareColTvl: "TVL ($M)",
    compareColApy: "实时 APY (%)",
    compareColScore: "综合安全分",
    compareColGrade: "评级",
    compareColT3: "T3 占比",
    menuLang: "界面语言 / Language",
    menuTheme: "外观主题 / Theme",
    themeSystem: "跟随系统",
    themeLight: "浅色",
    themeDark: "深色",
    footer: "基于开源项目 morpho-vault-counterfactuals（MIT License）构建 · 纯前端浏览器计算，直连 Morpho 公开只读 REST API，仅供研究分析，不构成投资建议。",
  },
  en: {
    title: "Morpho Vault Radar",
    subtitle: "Multi-Chain Collateral Look-Through · Counterfactual Stress Tests · 6D White-Box Scorecard (100% Client-Side)",
    tabSingle: "Single Vault Analysis",
    tabCompare: (chain, n) => `${chain} Leaderboard (${n})`,
    networkVaultHeader: "Network & Vault",
    networkLabel: "Network",
    vaultLabel: "Vault",
    customOption: "Custom vault address (0x...)",
    customPlaceholder: "Paste any MetaMorpho V1 / V2 vault address 0x...",
    customAnalyzeBtn: "Inspect Vault",
    invalidAddr: "Please enter a valid EVM contract address (0x followed by 40 hex characters).",
    paramsHeader: "Stress Parameters",
    oracleDrift: "Oracle Freeze Drift (%)",
    oracleDriftHelp: "Simulated downside collateral price move while the oracle stays frozen.",
    collateralShock: "Single-Block Crash (%)",
    collateralShockHelp: "Instantaneous step shock applied to collateral price.",
    topNExit: "Top-N Depositor Exit",
    topNExitHelp: "Simulate top-N depositors redeeming simultaneously to test queue rationing.",
    utilBand: "Utilization Alert Band (%)",
    utilBandHelp: "Target utilization ceiling before IRM steepens sharply.",
    gasGwei: "Gas Price (gwei)",
    gasGweiHelp: "Assumed gas price used to estimate liquidation profitability on small positions.",
    loadingVault: (chain, vault) => `Loading live data for ${vault} on ${chain}...`,
    loadError: "Failed to load vault data",
    retryBtn: "Retry",
    activeVaultPrefix: "Active Vault",
    contractLabel: "Contract",
    updatedLabel: "Updated",
    scoreHeader: "Safety Score & 6-Axis Hexagon Radar",
    safetyScore: "Safety Score",
    riskGrade: "Risk Grade",
    liveApy: "Live APY (Net)",
    tvlLabel: "Vault TVL",
    deductionsTitle: "White-Box Deductions & Risk Diagnostics",
    rulesTitle: "6D Weights & Red-Line Caps",
    metricBlock: "Block",
    metricAssets: "Total Assets",
    metricMarkets: "Underlying Markets",
    metricHhi: "Depositor HHI",
    metricHhiHelp: "Herfindahl-Hirschman Index of depositor concentration (0 to 1).",
    marketsHeader: "Underlying Collateral Markets",
    marketsCaption: "Look-through breakdown of each Morpho Blue market allocated by the vault, collateral risk tier, utilization, and LLTV.",
    colCollateral: "Collateral",
    colTier: "Risk Tier",
    tier1: "T1 Blue-chip",
    tier2: "T2 Yield Deriv.",
    tier3: "T3 PT/RWA/Other",
    colMarketId: "Market ID",
    colSupply: "Total Supply",
    colBorrow: "Total Borrowed",
    colIdle: "Idle Liquidity",
    colUtil: "Utilization",
    colLltv: "LLTV",
    colCap: "Supply Cap",
    riskHeader: "Six Counterfactual Risk Metrics",
    sweepHeader: "Sensitivity Stress Curves",
    sweepCascade: "Collateral Cascade — % Liquidatable Debt vs Drop",
    sweepOracle: "Oracle Freeze — % Bad Debt vs Price Drift",
    chartShockX: "Collateral Drop",
    chartDriftX: "Oracle Freeze Drop",
    chartFracY: "Risk Debt Fraction",
    findingsHeader: "Per-Detector Findings",
    rawEvidence: "Raw Evidence (JSON)",
    compareIntro: (chain, n) =>
      `Score all ${n} curated ${chain} vaults under current stress parameters to compare Safety Score vs Live APY (click any dot to inspect).`,
    compareBtn: (chain, n) => `Load & Compare All ${n} ${chain} Vaults`,
    compareLoading: (chain) => `Loading ${chain} vaults and computing 6D scores...`,
    compareScatterTitle: "Risk-Adjusted Yield: Safety Score vs Live APY (top-right is better)",
    compareColName: "Vault",
    compareColAsset: "Asset",
    compareColTvl: "TVL ($M)",
    compareColApy: "Live APY (%)",
    compareColScore: "Safety Score",
    compareColGrade: "Grade",
    compareColT3: "T3 Share",
    menuLang: "Language / 界面语言",
    menuTheme: "Theme / 外观主题",
    themeSystem: "System",
    themeLight: "Light",
    themeDark: "Dark",
    footer: "Built on open-source morpho-vault-counterfactuals (MIT License) · 100% client-side computation via public Morpho REST API. Research only, not financial advice.",
  },
};
