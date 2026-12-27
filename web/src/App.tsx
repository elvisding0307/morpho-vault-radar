import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Hexagon,
  RefreshCw,
  Search,
  ShieldAlert,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { HexagonRadar } from "./components/HexagonRadar";
import { ScatterChart, type ScatterRow } from "./components/ScatterChart";
import { SweepChart, type SweepPoint } from "./components/SweepChart";
import { TopMenu } from "./components/TopMenu";
import { DETECTOR_LABELS_ZH, TEXT } from "./data/i18n";
import {
  CHAIN_BY_ID,
  CHAIN_CONFIGS,
  PRESET_VAULTS_BY_CHAIN,
  type PresetVault,
} from "./data/presets";
import {
  computeHhi,
  formatDetectorZh,
  humanizeAmount,
  marketLltv,
  marketUtilization,
  runAllDetectors,
  runCollateralCascade,
  runOracleFreezeReplay,
} from "./engine/detectors";
import { BrowserVaultLRUCache, normalizeVaultAddress } from "./engine/lruCache";
import { fetchVaultFromMorpho } from "./engine/morphoClient";
import {
  classifyCollateralTier,
  computeVaultScorecard,
  DIMENSION_META,
} from "./engine/scoring";
import type { DetectorParams, Lang, ThemeMode, VaultRecord } from "./engine/types";

const CUSTOM_SENTINEL = "__CUSTOM__";

// Pure in-browser 15-minute TTL + strict 64-entry LRU + singleflight cache
const vaultCache = new BrowserVaultLRUCache({
  ttlMs: 15 * 60 * 1000,
  maxEntries: 64,
});

function formatTime(ms: number): string {
  const d = new Date(ms);
  return d.toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function shortAddr(addr: string): string {
  return addr.length > 12 ? `${addr.slice(0, 6)}...${addr.slice(-4)}` : addr;
}

function resolveSystemTheme(): "light" | "dark" {
  if (typeof window === "undefined") return "dark";
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function readInitialLang(): Lang {
  try {
    const qp = new URLSearchParams(window.location.search).get("lang");
    if (qp === "en" || qp === "zh") return qp;
    const saved = localStorage.getItem("mvcf_lang");
    if (saved === "en" || saved === "zh") return saved;
  } catch {
    // ignore
  }
  return "zh";
}

function readInitialTheme(): ThemeMode {
  try {
    const saved = localStorage.getItem("mvcf_theme");
    if (saved === "system" || saved === "light" || saved === "dark") return saved;
  } catch {
    // ignore
  }
  return "system";
}

export function App() {
  const [lang, setLang] = useState<Lang>(readInitialLang);
  const [theme, setTheme] = useState<ThemeMode>(readInitialTheme);
  const [activeTab, setActiveTab] = useState<"single" | "compare">("single");

  const [chainId, setChainId] = useState<number>(1);
  const [selectedVaultKey, setSelectedVaultKey] = useState<string>(
    PRESET_VAULTS_BY_CHAIN[1][0].address,
  );
  const [customInput, setCustomInput] = useState<string>(PRESET_VAULTS_BY_CHAIN[1][0].address);
  const [submittedCustomAddr, setSubmittedCustomAddr] = useState<string>(
    PRESET_VAULTS_BY_CHAIN[1][0].address,
  );

  // Stress parameters (instant browser-side recalculation)
  const [oracleDriftPct, setOracleDriftPct] = useState<number>(-10);
  const [collateralShockPct, setCollateralShockPct] = useState<number>(-20);
  const [topNExit, setTopNExit] = useState<number>(1);
  const [utilBandPct, setUtilBandPct] = useState<number>(92);
  const [gasGwei, setGasGwei] = useState<number>(CHAIN_BY_ID[1].defaultGasGwei);

  // Single-vault load state
  const [record, setRecord] = useState<VaultRecord | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [elapsedSec, setElapsedSec] = useState<number>(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState<number>(0);
  const [openDetectors, setOpenDetectors] = useState<Record<string, boolean>>({});
  const reqSeqRef = useRef<number>(0);

  // Leaderboard state (scoped per chain)
  const [lbRecordsByChain, setLbRecordsByChain] = useState<Record<number, VaultRecord[]>>({});
  const [lbLoading, setLbLoading] = useState<boolean>(false);
  const [lbProgress, setLbProgress] = useState<{ done: number; total: number; current: string }>({
    done: 0,
    total: 0,
    current: "",
  });
  const [lbWarnings, setLbWarnings] = useState<string[]>([]);

  const t = TEXT[lang];
  const chainCfg = CHAIN_BY_ID[chainId];
  const chainName = lang === "zh" ? chainCfg.labelZh : chainCfg.labelEn;
  const chainVaults = PRESET_VAULTS_BY_CHAIN[chainId];

  // Apply theme to document
  useEffect(() => {
    const apply = () => {
      const effective = theme === "system" ? resolveSystemTheme() : theme;
      document.documentElement.setAttribute("data-theme", effective);
    };
    apply();
    try {
      localStorage.setItem("mvcf_theme", theme);
    } catch {
      // ignore
    }
    if (theme !== "system") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [theme]);

  useEffect(() => {
    try {
      localStorage.setItem("mvcf_lang", lang);
    } catch {
      // ignore
    }
    document.title =
      lang === "zh"
        ? "Morpho Vault Radar — 多链金库风险穿透与六维评分"
        : "Morpho Vault Radar — Multi-Chain Vault Risk Scorecard";
  }, [lang]);

  // Determine active vault address & preset metadata
  const isCustomMode = selectedVaultKey === CUSTOM_SENTINEL;
  const activeRawAddress = isCustomMode ? submittedCustomAddr : selectedVaultKey;
  const normalizedAddr = normalizeVaultAddress(activeRawAddress);
  const selectedPreset: PresetVault | undefined = isCustomMode
    ? undefined
    : chainVaults.find((v) => v.address.toLowerCase() === selectedVaultKey.toLowerCase());

  const activeVaultDisplayName =
    selectedPreset?.name ??
    record?.snapshot.vaultName ??
    (normalizedAddr ? shortAddr(normalizedAddr) : "");

  // Handle network switch cleanly
  const handleSelectChain = (newCid: number) => {
    if (newCid === chainId) return;
    setChainId(newCid);
    const first = PRESET_VAULTS_BY_CHAIN[newCid][0];
    setSelectedVaultKey(first.address);
    setCustomInput(first.address);
    setSubmittedCustomAddr(first.address);
    setGasGwei(CHAIN_BY_ID[newCid].defaultGasGwei);
    setLbWarnings([]);
  };

  // Load active vault via in-browser 15m LRU cache
  useEffect(() => {
    if (!normalizedAddr) {
      setRecord(null);
      setLoading(false);
      setLoadError(null);
      return;
    }

    const cached = vaultCache.getCached(chainId, normalizedAddr);
    if (cached) {
      setRecord(cached);
      setLoading(false);
      setLoadError(null);
      return;
    }

    const seq = ++reqSeqRef.current;
    const controller = new AbortController();
    const startTs = performance.now();
    setLoading(true);
    setLoadError(null);
    setElapsedSec(0);

    const timer = window.setInterval(() => {
      setElapsedSec((performance.now() - startTs) / 1000);
    }, 100);

    vaultCache
      .getOrFetch(chainId, normalizedAddr, (cid, addr) =>
        fetchVaultFromMorpho(cid, addr, controller.signal),
      )
      .then((rec) => {
        if (reqSeqRef.current !== seq) return;
        setRecord(rec);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (reqSeqRef.current !== seq) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        setLoadError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      })
      .finally(() => {
        window.clearInterval(timer);
      });

    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [chainId, normalizedAddr, retryNonce]);

  const params: DetectorParams = useMemo(
    () => ({
      oracleDrift: oracleDriftPct / 100,
      collateralShock: collateralShockPct / 100,
      topNExit,
      utilBand: utilBandPct / 100,
      gasGwei,
    }),
    [oracleDriftPct, collateralShockPct, topNExit, utilBandPct, gasGwei],
  );

  // Pure client-side detector + 6D scorecard + sensitivity sweeps (< 5ms)
  const analysis = useMemo(() => {
    if (!record) return null;
    const snap = record.snapshot;
    const results = runAllDetectors(snap, params);
    const scorecard = computeVaultScorecard(snap, results, record.symbolMap);

    const cascadeShocks = [-0.02, -0.05, -0.1, -0.15, -0.2, -0.25, -0.3, -0.4, -0.5];
    const cascadeSweep: SweepPoint[] = cascadeShocks.map((s) => ({
      dropPct: Math.round(Math.abs(s) * 100),
      label: `${Math.round(s * 100)}%`,
      value: runCollateralCascade(snap, s).headlineMetric,
    }));

    const oracleDrifts = [-0.02, -0.05, -0.1, -0.15, -0.2, -0.25];
    const oracleSweep: SweepPoint[] = oracleDrifts.map((d) => ({
      dropPct: Math.round(Math.abs(d) * 100),
      label: `${Math.round(d * 100)}%`,
      value: runOracleFreezeReplay(snap, d).headlineMetric,
    }));

    return { results, scorecard, cascadeSweep, oracleSweep, hhi: computeHhi(snap) };
  }, [record, params]);

  // Load all preset vaults for the selected chain into browser LRU cache
  const handleRunLeaderboard = async () => {
    setLbLoading(true);
    setLbWarnings([]);
    const list = PRESET_VAULTS_BY_CHAIN[chainId];
    const collected: VaultRecord[] = [];
    const warns: string[] = [];

    for (let i = 0; i < list.length; i++) {
      const v = list[i];
      setLbProgress({ done: i, total: list.length, current: v.name });
      try {
        const rec = await vaultCache.getOrFetch(chainId, v.address, (cid, addr) =>
          fetchVaultFromMorpho(cid, addr),
        );
        collected.push(rec);
      } catch (err) {
        warns.push(`${v.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
      setLbProgress({ done: i + 1, total: list.length, current: v.name });
    }

    setLbRecordsByChain((prev) => ({ ...prev, [chainId]: collected }));
    setLbWarnings(warns);
    setLbLoading(false);
  };

  // Re-score cached leaderboard records instantly when sliders change
  const leaderboardRows = useMemo(() => {
    const recs = lbRecordsByChain[chainId];
    if (!recs || recs.length === 0) return [];
    const presetByAddr = new Map(
      chainVaults.map((v) => [v.address.toLowerCase(), v]),
    );
    return recs
      .map((rec) => {
        const preset = presetByAddr.get(rec.vaultAddress.toLowerCase());
        const res = runAllDetectors(rec.snapshot, params);
        const sc = computeVaultScorecard(rec.snapshot, res, rec.symbolMap);
        const apyPct = Math.round((rec.apyMeta.apy ?? 0) * 10000) / 100;
        const tvlM = Math.round(((rec.apyMeta.tvlUsd ?? 0) / 1e6) * 100) / 100;
        return {
          address: preset?.address ?? rec.vaultAddress,
          name: preset?.name ?? rec.snapshot.vaultName ?? shortAddr(rec.vaultAddress),
          asset: preset?.asset ?? rec.snapshot.loanSymbol,
          tvlM,
          apyPct,
          score: sc.totalScore,
          grade: sc.grade,
          gradeColor: sc.gradeColor,
          t3Pct: Math.round(sc.tierMix[3] * 100),
          dimensions: sc.dimensions,
        };
      })
      .sort((a, b) => b.score - a.score);
  }, [lbRecordsByChain, chainId, chainVaults, params]);

  const scatterRows: ScatterRow[] = useMemo(
    () =>
      leaderboardRows.map((r) => ({
        address: r.address,
        name: r.name,
        asset: r.asset,
        tvlM: r.tvlM,
        apyPct: r.apyPct,
        score: r.score,
        grade: r.grade,
        gradeColor: r.gradeColor,
      })),
    [leaderboardRows],
  );

  const apyDisplay = useMemo(() => {
    if (!record) return "N/A";
    const { apy, netApy } = record.apyMeta;
    if (apy === null) return "N/A";
    let str = `${(apy * 100).toFixed(2)}%`;
    if (netApy !== null && Math.abs(netApy - apy) >= 1e-4) {
      str += ` (${(netApy * 100).toFixed(2)}%)`;
    }
    return str;
  }, [record]);

  const tvlDisplay = useMemo(() => {
    if (!record || record.apyMeta.tvlUsd === null) return "N/A";
    const tvl = record.apyMeta.tvlUsd;
    if (tvl >= 1e9) return `$${(tvl / 1e9).toFixed(2)}B`;
    if (tvl >= 1e6) return `$${(tvl / 1e6).toFixed(2)}M`;
    if (tvl >= 1e3) return `$${(tvl / 1e3).toFixed(1)}K`;
    return `$${tvl.toFixed(0)}`;
  }, [record]);

  return (
    <div className="app-shell">
      {/* ==================== LEFT CONTROL RAIL ==================== */}
      <aside className="sidebar">
        <div className="sidebar-brand">
          <div className="brand-mark">
            <Hexagon size={18} strokeWidth={2.2} />
          </div>
          <div>
            <div className="brand-name">Morpho Radar</div>
            <div className="brand-tag">Client-Side Risk Desk</div>
          </div>
        </div>

        <div>
          <div className="sidebar-section-title">{t.networkVaultHeader}</div>
          <div className="field-label">{t.networkLabel}</div>
          <div className="chain-pills" role="group" aria-label={t.networkLabel}>
            {CHAIN_CONFIGS.map((c) => (
              <button
                key={c.chainId}
                type="button"
                className={`chain-pill ${chainId === c.chainId ? "active" : ""}`}
                data-testid={`chain-btn-${c.chainId}`}
                onClick={() => handleSelectChain(c.chainId)}
              >
                {c.shortLabel}
              </button>
            ))}
          </div>

          <div style={{ marginTop: 12 }}>
            <label className="field-label" htmlFor="vault-select">
              {t.vaultLabel}
            </label>
            <select
              id="vault-select"
              className="select-input"
              value={selectedVaultKey}
              onChange={(e) => {
                const val = e.target.value;
                setSelectedVaultKey(val);
                if (val === CUSTOM_SENTINEL) {
                  setCustomInput(chainVaults[0].address);
                  setSubmittedCustomAddr(chainVaults[0].address);
                }
              }}
            >
              {chainVaults.map((v) => (
                <option key={v.address} value={v.address}>
                  {v.name} · {lang === "zh" ? v.tagZh : v.tagEn}
                </option>
              ))}
              <option value={CUSTOM_SENTINEL}>{t.customOption}</option>
            </select>

            {isCustomMode && (
              <div className="custom-addr-row">
                <input
                  type="text"
                  className="text-input"
                  value={customInput}
                  placeholder={t.customPlaceholder}
                  onChange={(e) => setCustomInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") setSubmittedCustomAddr(customInput.trim());
                  }}
                />
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => setSubmittedCustomAddr(customInput.trim())}
                >
                  <Search size={14} />
                  {t.customAnalyzeBtn}
                </button>
              </div>
            )}
          </div>
        </div>

        <div className="divider" />

        <div>
          <div className="sidebar-section-title">{t.paramsHeader}</div>
          <div className="slider-group">
            <div className="slider-item">
              <label>
                <span>{t.oracleDrift}</span>
                <span className="slider-value">{oracleDriftPct}%</span>
              </label>
              <input
                type="range"
                min={-30}
                max={-1}
                step={1}
                value={oracleDriftPct}
                onChange={(e) => setOracleDriftPct(Number(e.target.value))}
              />
              <div className="slider-hint">{t.oracleDriftHelp}</div>
            </div>

            <div className="slider-item">
              <label>
                <span>{t.collateralShock}</span>
                <span className="slider-value">{collateralShockPct}%</span>
              </label>
              <input
                type="range"
                min={-50}
                max={-1}
                step={1}
                value={collateralShockPct}
                onChange={(e) => setCollateralShockPct(Number(e.target.value))}
              />
              <div className="slider-hint">{t.collateralShockHelp}</div>
            </div>

            <div className="slider-item">
              <label>
                <span>{t.topNExit}</span>
                <span className="slider-value">Top-{topNExit}</span>
              </label>
              <input
                type="range"
                min={1}
                max={5}
                step={1}
                value={topNExit}
                onChange={(e) => setTopNExit(Number(e.target.value))}
              />
              <div className="slider-hint">{t.topNExitHelp}</div>
            </div>

            <div className="slider-item">
              <label>
                <span>{t.utilBand}</span>
                <span className="slider-value">{utilBandPct}%</span>
              </label>
              <input
                type="range"
                min={80}
                max={99}
                step={1}
                value={utilBandPct}
                onChange={(e) => setUtilBandPct(Number(e.target.value))}
              />
              <div className="slider-hint">{t.utilBandHelp}</div>
            </div>

            <div className="slider-item">
              <label>
                <span>{t.gasGwei}</span>
                <span className="slider-value">{gasGwei} gwei</span>
              </label>
              <input
                type="range"
                min={1}
                max={200}
                step={1}
                value={gasGwei}
                onChange={(e) => setGasGwei(Number(e.target.value))}
              />
              <div className="slider-hint">{t.gasGweiHelp}</div>
            </div>
          </div>
        </div>
      </aside>

      {/* ==================== MAIN CONTENT ==================== */}
      <main className="main-area">
        <header className="topbar">
          <div>
            <h1 className="page-title">{t.title}</h1>
            <p className="page-subtitle">{t.subtitle}</p>
          </div>
          <TopMenu
            lang={lang}
            onChangeLang={setLang}
            theme={theme}
            onChangeTheme={setTheme}
            t={t}
          />
        </header>

        <div className="content-wrap">
          <div className="tabs-bar" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "single"}
              className={`tab-btn ${activeTab === "single" ? "active" : ""}`}
              onClick={() => setActiveTab("single")}
            >
              {t.tabSingle}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "compare"}
              className={`tab-btn ${activeTab === "compare" ? "active" : ""}`}
              data-testid="tab-compare"
              onClick={() => setActiveTab("compare")}
            >
              {t.tabCompare(chainName, chainVaults.length)}
            </button>
          </div>

          {/* ==================== TAB 1: SINGLE VAULT ==================== */}
          {activeTab === "single" && (
            <>
              {!normalizedAddr && (
                <div className="error-banner" role="alert">
                  <span>{t.invalidAddr}</span>
                </div>
              )}

              {loading && (
                <div className="loading-banner" data-testid="loading-banner" role="status">
                  <div className="spinner" />
                  <div>
                    <div style={{ fontWeight: 600 }}>
                      {t.loadingVault(chainName, activeVaultDisplayName)}
                    </div>
                  </div>
                  <span className="loading-elapsed">{elapsedSec.toFixed(1)}s</span>
                </div>
              )}

              {loadError && !loading && (
                <div className="error-banner" role="alert">
                  <span>
                    <strong>{t.loadError}:</strong> {loadError}
                  </span>
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={() => setRetryNonce((n) => n + 1)}
                  >
                    <RefreshCw size={14} />
                    {t.retryBtn}
                  </button>
                </div>
              )}

              {record && analysis && (
                <>
                  {/* Active Vault Info Banner */}
                  <div className="vault-banner">
                    <div className="vault-banner-top">
                      <strong>
                        {t.activeVaultPrefix}: {activeVaultDisplayName}
                      </strong>
                      <span className="badge badge-accent">{chainName}</span>
                      <span className="badge">{record.snapshot.loanSymbol || selectedPreset?.asset}</span>
                      {record.snapshot.vaultVersion && (
                        <span className="badge">{record.snapshot.vaultVersion.toUpperCase()}</span>
                      )}
                    </div>
                    {selectedPreset && (
                      <div style={{ fontSize: 13, color: "var(--text-secondary)" }}>
                        {lang === "zh" ? selectedPreset.descZh : selectedPreset.descEn}
                      </div>
                    )}
                    <div className="vault-banner-meta">
                      <span className="mono">
                        {t.contractLabel}: {record.snapshot.vaultAddress}
                      </span>
                      <span className="mono">
                        {t.updatedLabel}: {formatTime(record.fetchedAt)}
                      </span>
                      <a
                        href={chainCfg.morphoUrl(record.snapshot.vaultAddress)}
                        target="_blank"
                        rel="noreferrer"
                      >
                        Morpho <ExternalLink size={12} />
                      </a>
                      <a
                        href={chainCfg.explorerUrl(record.snapshot.vaultAddress)}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {chainCfg.explorerName} <ExternalLink size={12} />
                      </a>
                    </div>
                  </div>

                  {/* Scorecard + Hexagon Radar */}
                  <section className="card">
                    <h2 className="section-heading">{t.scoreHeader}</h2>
                    <div className="score-grid" style={{ marginTop: 14 }}>
                      <div>
                        <div className="score-kpis">
                          <div className="mini-kpi">
                            <div className="mini-kpi-label">{t.safetyScore}</div>
                            <div
                              className="mini-kpi-val"
                              style={{ color: analysis.scorecard.gradeColor }}
                            >
                              {analysis.scorecard.totalScore.toFixed(1)}
                              <span style={{ fontSize: 12, color: "var(--text-muted)" }}> / 100</span>
                            </div>
                          </div>
                          <div className="mini-kpi">
                            <div className="mini-kpi-label">{t.riskGrade}</div>
                            <div
                              className="mini-kpi-val"
                              style={{ color: analysis.scorecard.gradeColor }}
                            >
                              {lang === "zh"
                                ? `${analysis.scorecard.grade} 级`
                                : `Grade ${analysis.scorecard.grade}`}
                            </div>
                          </div>
                          <div className="mini-kpi">
                            <div className="mini-kpi-label">{t.liveApy}</div>
                            <div className="mini-kpi-val" style={{ fontSize: 15 }}>
                              {apyDisplay}
                            </div>
                          </div>
                          <div className="mini-kpi">
                            <div className="mini-kpi-label">{t.tvlLabel}</div>
                            <div className="mini-kpi-val">{tvlDisplay}</div>
                          </div>
                        </div>

                        <div
                          className="grade-strip"
                          style={{ borderLeftColor: analysis.scorecard.gradeColor }}
                        >
                          {analysis.scorecard.grade} ·{" "}
                          {lang === "zh"
                            ? analysis.scorecard.gradeLabelZh
                            : analysis.scorecard.gradeLabelEn}
                          {analysis.scorecard.capsTriggeredZh.length > 0 && lang === "zh"
                            ? `（已触发红线封顶，原始加权分 ${analysis.scorecard.rawWeightedScore.toFixed(1)}）`
                            : ""}
                        </div>

                        <div className="dim-bars">
                          {DIMENSION_META.map((meta) => {
                            const score = analysis.scorecard.dimensions[meta.key];
                            const weightPct = Math.round(meta.weight * 100);
                            const label = lang === "zh" ? meta.labelZh : meta.labelEn;
                            return (
                              <div key={meta.key}>
                                <div className="dim-bar-head">
                                  <span>
                                    {label}{" "}
                                    <span style={{ color: "var(--text-muted)", fontSize: 11.5 }}>
                                      ({weightPct}%)
                                    </span>
                                  </span>
                                  <span className="mono" style={{ fontWeight: 700 }}>
                                    {Math.round(score)} / 100
                                  </span>
                                </div>
                                <div className="dim-bar-track">
                                  <div
                                    className="dim-bar-fill"
                                    style={{
                                      width: `${Math.min(100, Math.max(0, score))}%`,
                                      backgroundColor: analysis.scorecard.gradeColor,
                                    }}
                                  />
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>

                      <HexagonRadar
                        scorecard={analysis.scorecard}
                        lang={lang}
                        rulesTitle={t.rulesTitle}
                      />
                    </div>

                    {/* White-Box Diagnostics Card */}
                    {(() => {
                      const caps =
                        lang === "zh"
                          ? analysis.scorecard.capsTriggeredZh
                          : analysis.scorecard.capsTriggeredEn;
                      const notes =
                        lang === "zh" ? analysis.scorecard.notesZh : analysis.scorecard.notesEn;
                      const hasCap = caps.length > 0;
                      const borderCol = hasCap ? "#ef4444" : analysis.scorecard.gradeColor;
                      const bgCol = hasCap
                        ? "rgba(239,68,68,0.08)"
                        : analysis.scorecard.totalScore >= 85
                          ? "rgba(16,185,129,0.08)"
                          : "rgba(245,158,11,0.08)";
                      const gradeTxt =
                        lang === "zh"
                          ? analysis.scorecard.gradeLabelZh
                          : analysis.scorecard.gradeLabelEn;

                      return (
                        <div
                          className="diag-card"
                          style={{
                            border: `1.5px solid ${borderCol}`,
                            borderLeft: `6px solid ${borderCol}`,
                            background: bgCol,
                          }}
                        >
                          <div className="diag-head">
                            <span style={{ fontSize: 15, fontWeight: 700, display: "inline-flex", alignItems: "center", gap: 6 }}>
                              <ShieldAlert size={16} color={borderCol} />
                              {t.deductionsTitle}
                            </span>
                            <span className="diag-pill" style={{ background: borderCol }}>
                              {analysis.scorecard.totalScore.toFixed(1)} / 100 · {analysis.scorecard.grade} ({gradeTxt})
                            </span>
                          </div>
                          {caps.map((c, idx) => (
                            <div key={idx} className="cap-alert">
                              🚨 {c}
                            </div>
                          ))}
                          <ul className="diag-list">
                            {notes.map((n, idx) => (
                              <li key={idx}>{n}</li>
                            ))}
                          </ul>
                        </div>
                      );
                    })()}
                  </section>

                  {/* Snapshot KPI Strip */}
                  <div className="kpi-strip">
                    <div className="kpi-card">
                      <div className="kpi-card-label">{t.metricBlock}</div>
                      <div className="kpi-card-val">
                        {record.snapshot.block > 0
                          ? record.snapshot.block.toLocaleString("en-US")
                          : "--"}
                      </div>
                    </div>
                    <div className="kpi-card">
                      <div className="kpi-card-label">{t.metricAssets}</div>
                      <div className="kpi-card-val">
                        {humanizeAmount(
                          record.snapshot.totalAssets,
                          record.snapshot.loanDecimals,
                          record.snapshot.loanSymbol,
                        )}
                      </div>
                    </div>
                    <div className="kpi-card">
                      <div className="kpi-card-label">{t.metricMarkets}</div>
                      <div className="kpi-card-val">{record.snapshot.markets.length}</div>
                    </div>
                    <div className="kpi-card" title={t.metricHhiHelp}>
                      <div className="kpi-card-label">{t.metricHhi}</div>
                      <div className="kpi-card-val">{analysis.hhi.toFixed(3)}</div>
                    </div>
                  </div>

                  {/* Underlying Collateral Markets Table */}
                  {record.snapshot.markets.length > 0 && (
                    <section className="card">
                      <h2 className="section-heading">{t.marketsHeader}</h2>
                      <p className="section-caption">{t.marketsCaption}</p>
                      <div className="table-wrap">
                        <table className="data-table">
                          <thead>
                            <tr>
                              <th>{t.colCollateral}</th>
                              <th>{t.colTier}</th>
                              <th>{t.colMarketId}</th>
                              <th>{t.colSupply}</th>
                              <th>{t.colBorrow}</th>
                              <th>{t.colIdle}</th>
                              <th>{t.colUtil}</th>
                              <th>{t.colLltv}</th>
                              <th>{t.colCap}</th>
                            </tr>
                          </thead>
                          <tbody>
                            {[...record.snapshot.markets]
                              .sort((a, b) =>
                                b.totalSupplyAssets > a.totalSupplyAssets
                                  ? 1
                                  : b.totalSupplyAssets < a.totalSupplyAssets
                                    ? -1
                                    : 0,
                              )
                              .map((m) => {
                                const sym = record.symbolMap[m.collateralToken.toLowerCase()];
                                const tier = classifyCollateralTier(sym);
                                const tierLabel =
                                  tier === 1 ? t.tier1 : tier === 2 ? t.tier2 : t.tier3;
                                const idle =
                                  m.totalSupplyAssets > m.totalBorrowAssets
                                    ? m.totalSupplyAssets - m.totalBorrowAssets
                                    : 0n;
                                const util = marketUtilization(m);
                                const utilStr = Number.isFinite(util)
                                  ? `${(util * 100).toFixed(1)}%`
                                  : "∞";
                                return (
                                  <tr key={m.marketId}>
                                    <td>
                                      <strong>{sym ?? shortAddr(m.collateralToken)}</strong>
                                      {sym && (
                                        <span
                                          className="mono"
                                          style={{
                                            marginLeft: 6,
                                            fontSize: 11,
                                            color: "var(--text-muted)",
                                          }}
                                        >
                                          {shortAddr(m.collateralToken)}
                                        </span>
                                      )}
                                    </td>
                                    <td>
                                      <span className={`tier-pill tier-${tier}`}>{tierLabel}</span>
                                    </td>
                                    <td className="mono" style={{ color: "var(--text-muted)" }}>
                                      {m.marketId.slice(0, 10)}...{m.marketId.slice(-6)}
                                    </td>
                                    <td className="mono">
                                      {humanizeAmount(
                                        m.totalSupplyAssets,
                                        record.snapshot.loanDecimals,
                                        record.snapshot.loanSymbol,
                                      )}
                                    </td>
                                    <td className="mono">
                                      {humanizeAmount(
                                        m.totalBorrowAssets,
                                        record.snapshot.loanDecimals,
                                        record.snapshot.loanSymbol,
                                      )}
                                    </td>
                                    <td className="mono">
                                      {humanizeAmount(
                                        idle,
                                        record.snapshot.loanDecimals,
                                        record.snapshot.loanSymbol,
                                      )}
                                    </td>
                                    <td
                                      className="mono"
                                      style={{
                                        fontWeight: util > utilBandPct / 100 ? 700 : 500,
                                        color:
                                          util > 1.0
                                            ? "#ef4444"
                                            : util > utilBandPct / 100
                                              ? "#f59e0b"
                                              : undefined,
                                      }}
                                    >
                                      {utilStr}
                                    </td>
                                    <td className="mono">{(marketLltv(m) * 100).toFixed(1)}%</td>
                                    <td className="mono">
                                      {humanizeAmount(
                                        m.supplyCap,
                                        record.snapshot.loanDecimals,
                                        record.snapshot.loanSymbol,
                                      )}
                                    </td>
                                  </tr>
                                );
                              })}
                          </tbody>
                        </table>
                      </div>
                    </section>
                  )}

                  {/* Six Counterfactual Risk Cards */}
                  <section>
                    <h2 className="section-heading" style={{ marginBottom: 12 }}>
                      {t.riskHeader}
                    </h2>
                    <div className="detector-grid">
                      {analysis.results.map((r) => {
                        const label = lang === "zh" ? DETECTOR_LABELS_ZH[r.name] : r.name;
                        return (
                          <div key={r.name} className="detector-kpi">
                            <div className="detector-kpi-title">{label}</div>
                            <div className="detector-kpi-num">
                              {(r.headlineMetric * 100).toFixed(1)}%
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </section>

                  {/* Sensitivity Sweep Charts */}
                  <section>
                    <h2 className="section-heading" style={{ marginBottom: 12 }}>
                      {t.sweepHeader}
                    </h2>
                    <div className="charts-grid">
                      <SweepChart
                        title={t.sweepCascade}
                        points={analysis.cascadeSweep}
                        xLabel={t.chartShockX}
                        yLabel={t.chartFracY}
                        color="#3b82f6"
                      />
                      <SweepChart
                        title={t.sweepOracle}
                        points={analysis.oracleSweep}
                        xLabel={t.chartDriftX}
                        yLabel={t.chartFracY}
                        color="#ef4444"
                      />
                    </div>
                  </section>

                  {/* Per-Detector Deep-Dive Accordions */}
                  <section>
                    <h2 className="section-heading" style={{ marginBottom: 12 }}>
                      {t.findingsHeader}
                    </h2>
                    <div className="accordion-list">
                      {analysis.results.map((r) => {
                        const isOpen = !!openDetectors[r.name];
                        const label =
                          lang === "zh"
                            ? `${DETECTOR_LABELS_ZH[r.name]} (${r.name})`
                            : r.name;
                        const explanation =
                          lang === "zh" ? formatDetectorZh(r, record.snapshot) : r.interpretation;
                        return (
                          <div key={r.name} className="accordion-item">
                            <button
                              type="button"
                              className="accordion-trigger"
                              onClick={() =>
                                setOpenDetectors((prev) => ({
                                  ...prev,
                                  [r.name]: !prev[r.name],
                                }))
                              }
                            >
                              <span>
                                {label} —{" "}
                                <span className="mono">{(r.headlineMetric * 100).toFixed(1)}%</span>
                              </span>
                              {isOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                            </button>
                            {isOpen && (
                              <div className="accordion-body">
                                <p style={{ marginTop: 12 }}>{explanation}</p>
                                <div
                                  style={{
                                    fontSize: 11.5,
                                    color: "var(--text-muted)",
                                    marginBottom: 6,
                                  }}
                                >
                                  {t.rawEvidence}
                                </div>
                                <pre className="json-pre">
                                  {JSON.stringify(r.evidence, null, 2)}
                                </pre>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </section>
                </>
              )}
            </>
          )}

          {/* ==================== TAB 2: CHAIN LEADERBOARD ==================== */}
          {activeTab === "compare" && (
            <>
              <div className="card">
                <p style={{ marginTop: 0, color: "var(--text-secondary)" }}>
                  {t.compareIntro(chainName, chainVaults.length)}
                </p>
                <button
                  type="button"
                  className="btn-primary"
                  disabled={lbLoading}
                  data-testid="run-leaderboard-btn"
                  onClick={handleRunLeaderboard}
                >
                  {lbLoading && <span className="spinner" style={{ width: 14, height: 14, borderWidth: 2 }} />}
                  {t.compareBtn(chainName, chainVaults.length)}
                </button>
              </div>

              {lbLoading && (
                <div className="progress-box">
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13 }}>
                    <span>
                      {t.compareLoading(chainName)} ({lbProgress.done}/{lbProgress.total} ·{" "}
                      {lbProgress.current})
                    </span>
                    <span className="mono">
                      {lbProgress.total > 0
                        ? Math.round((lbProgress.done / lbProgress.total) * 100)
                        : 0}
                      %
                    </span>
                  </div>
                  <div className="progress-track">
                    <div
                      className="progress-fill"
                      style={{
                        width: `${lbProgress.total > 0 ? (lbProgress.done / lbProgress.total) * 100 : 0}%`,
                      }}
                    />
                  </div>
                </div>
              )}

              {lbWarnings.length > 0 && (
                <div className="error-banner">
                  <div>{lbWarnings.join(" · ")}</div>
                </div>
              )}

              {leaderboardRows.length > 0 && (
                <>
                  <div className="card">
                    <div className="table-wrap">
                      <table className="data-table">
                        <thead>
                          <tr>
                            <th>{t.compareColName}</th>
                            <th>{t.compareColAsset}</th>
                            <th>{t.compareColTvl}</th>
                            <th>{t.compareColApy}</th>
                            <th>{t.compareColScore}</th>
                            <th>{t.compareColGrade}</th>
                            <th>{t.compareColT3}</th>
                            {DIMENSION_META.map((m) => (
                              <th key={m.key}>{lang === "zh" ? m.labelZh : m.labelEn}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {leaderboardRows.map((row) => (
                            <tr
                              key={row.address}
                              style={{ cursor: "pointer" }}
                              onClick={() => {
                                setSelectedVaultKey(row.address);
                                setActiveTab("single");
                              }}
                            >
                              <td>
                                <strong>{row.name}</strong>
                              </td>
                              <td className="mono">{row.asset}</td>
                              <td className="mono">{row.tvlM.toFixed(2)}</td>
                              <td className="mono">{row.apyPct.toFixed(2)}%</td>
                              <td
                                className="mono"
                                style={{ fontWeight: 700, color: row.gradeColor }}
                              >
                                {row.score.toFixed(1)}
                              </td>
                              <td>
                                <span
                                  className="badge"
                                  style={{ background: row.gradeColor, color: "#fff" }}
                                >
                                  {row.grade}
                                </span>
                              </td>
                              <td className="mono">{row.t3Pct}%</td>
                              {DIMENSION_META.map((m) => (
                                <td key={m.key} className="mono">
                                  {Math.round(row.dimensions[m.key])}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  <ScatterChart
                    title={t.compareScatterTitle}
                    rows={scatterRows}
                    xLabel={t.compareColScore}
                    yLabel={t.compareColApy}
                    onSelectVault={(addr) => {
                      setSelectedVaultKey(addr);
                      setActiveTab("single");
                    }}
                  />
                </>
              )}
            </>
          )}

          <footer className="footer">{t.footer}</footer>
        </div>
      </main>
    </div>
  );
}
