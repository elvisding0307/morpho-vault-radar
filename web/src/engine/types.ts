export type Lang = "zh" | "en";
export type ThemeMode = "system" | "light" | "dark";

export interface MarketState {
  marketId: string;
  block: number;
  timestamp: number;
  collateralToken: string;
  loanToken: string;
  totalSupplyAssets: bigint;
  totalBorrowAssets: bigint;
  totalCollateralAssets: bigint;
  oraclePrice36Dec: bigint;
  lltvWad: bigint;
  supplyCap: bigint;
}

export interface BorrowerPosition {
  marketId: string;
  borrower: string;
  collateral: bigint;
  debtAssets: bigint;
}

export interface DepositorShare {
  address: string;
  shares: bigint;
}

export interface VaultSnapshot {
  vaultAddress: string;
  vaultName?: string;
  vaultVersion?: "v1" | "v2";
  block: number;
  timestamp: number;
  totalAssets: bigint;
  totalShares: bigint;
  loanSymbol: string;
  loanDecimals: number;
  topDepositors: DepositorShare[];
  markets: MarketState[];
  borrowers: BorrowerPosition[];
}

export interface ApyMeta {
  apy: number | null;
  netApy: number | null;
  tvlUsd: number | null;
}

export interface VaultRecord {
  chainId: number;
  vaultAddress: string;
  snapshot: VaultSnapshot;
  apyMeta: ApyMeta;
  symbolMap: Record<string, string>;
  fetchedAt: number; // ms epoch
}

export type DetectorName =
  | "OracleFreezeReplay"
  | "CollateralCascade"
  | "DepositorExitShock"
  | "UtilizationInversion"
  | "LiquidationLatency"
  | "LTVDistributionStress";

export interface DetectorResult {
  name: DetectorName;
  headlineMetric: number;
  headlineUnit: string;
  interpretation: string;
  evidence: Record<string, unknown>;
}

export interface DetectorParams {
  oracleDrift: number; // negative fraction, e.g. -0.10
  collateralShock: number; // negative fraction, e.g. -0.20
  topNExit: number; // 1..5
  utilBand: number; // 0.80..0.99
  gasGwei: number; // 1..200
}

export type DimensionKey =
  | "oracle_resilience"
  | "crash_resilience"
  | "liquidity"
  | "borrower_buffer"
  | "collateral_quality"
  | "depositor_diversity";

export interface VaultScorecard {
  totalScore: number;
  rawWeightedScore: number;
  grade: "A" | "B" | "C" | "D";
  gradeLabelZh: string;
  gradeLabelEn: string;
  gradeColor: string;
  dimensions: Record<DimensionKey, number>;
  notesZh: string[];
  notesEn: string[];
  capsTriggeredZh: string[];
  capsTriggeredEn: string[];
  tierMix: Record<1 | 2 | 3, number>;
}
