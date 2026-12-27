import { ExternalLink, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { DetectorSection } from "./components/DetectorSection";
import { LeaderboardTab, type LeaderboardRow } from "./components/LeaderboardTab";
import { MarketsTable } from "./components/MarketsTable";
import { ScorecardSection } from "./components/ScorecardSection";
import { CUSTOM_VAULT_SENTINEL, Sidebar } from "./components/Sidebar";
import type { SweepPoint } from "./components/SweepChart";
import { TopMenu } from "./components/TopMenu";
import { TEXT } from "./data/i18n";
import {
  CHAIN_BY_ID,
  PRESET_VAULTS_BY_CHAIN,
  type PresetVault,
} from "./data/presets";
import {
  computeHhi,
  humanizeAmount,
  runAllDetectors,
  runCollateralCascade,
  runOracleFreezeReplay,
} from "./engine/detectors";
import { BrowserVaultLRUCache, normalizeVaultAddress } from "./engine/lruCache";
import { fetchVaultFromMorpho } from "./engine/morphoClient";
import { computeVaultScorecard } from "./engine/scoring";
import type { DetectorParams, Lang, ThemeMode, VaultRecord } from "./engine/types";
import { formatApy, formatTime, formatTvlUsd, shortAddr } from "./utils/format";

// Pure in-browser 15-minute TTL + strict 64-entry LRU + singleflight cache
const vaultCache = new BrowserVaultLRUCache({
  ttlMs: 15 * 60 * 1000,
  maxEntries: 64,
});

const LEADERBOARD_CONCURRENCY = 2;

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
    // ignore storage errors
  }
  return "zh";
}

function readInitialTheme(): ThemeMode {
  try {
    const saved = localStorage.getItem("mvcf_theme");
    if (saved === "system" || saved === "light" || saved === "dark") return saved;
  } catch {
    // ignore storage errors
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
  const lbSeqRef = useRef<number>(0);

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
      // ignore storage errors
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
      // ignore storage errors
    }
    document.title =
      lang === "zh"
        ? "Morpho Vault Radar — 多链金库风险穿透与六维评分"
        : "Morpho Vault Radar — Multi-Chain Vault Risk Scorecard";
  }, [lang]);

  // Determine active vault address & preset metadata
  const isCustomMode = selectedVaultKey === CUSTOM_VAULT_SENTINEL;
  const activeRawAddress = isCustomMode ? submittedCustomAddr : selectedVaultKey;
  const normalizedAddr = normalizeVaultAddress(activeRawAddress);
  const selectedPreset: PresetVault | undefined = isCustomMode
    ? undefined
    : chainVaults.find((v) => v.address.toLowerCase() === selectedVaultKey.toLowerCase());

  const activeVaultDisplayName =
    selectedPreset?.name ??
    record?.snapshot.vaultName ??
    (normalizedAddr ? shortAddr(normalizedAddr) : "");

  // Handle network switch cleanly (cancels any in-flight leaderboard UI progress for previous chain)
  const handleSelectChain = (newCid: number) => {
    if (newCid === chainId) return;
    lbSeqRef.current += 1;
    setLbLoading(false);
    setLbWarnings([]);
    setChainId(newCid);
    const first = PRESET_VAULTS_BY_CHAIN[newCid][0];
    setSelectedVaultKey(first.address);
    setCustomInput(first.address);
    setSubmittedCustomAddr(first.address);
    setGasGwei(CHAIN_BY_ID[newCid].defaultGasGwei);
  };

  // Load active vault via in-browser 15m LRU cache.
  // Note: intentionally omit view-scoped AbortSignal from the shared singleflight cache
  // so fast tab/vault switching never cancels another caller's shared fetch; reqSeqRef
  // safely discards stale UI updates while letting the cache warm up.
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
    const startTs = performance.now();
    setLoading(true);
    setLoadError(null);
    setElapsedSec(0);

    const timer = window.setInterval(() => {
      setElapsedSec((performance.now() - startTs) / 1000);
    }, 100);

    vaultCache
      .getOrFetch(chainId, normalizedAddr, (cid, addr) => fetchVaultFromMorpho(cid, addr))
      .then((rec) => {
        if (reqSeqRef.current !== seq) return;
        setRecord(rec);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (reqSeqRef.current !== seq) return;
        setLoadError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      })
      .finally(() => {
        window.clearInterval(timer);
      });

    return () => {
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

  // Load all preset vaults for the selected chain into browser LRU cache with bounded concurrency
  const handleRunLeaderboard = async () => {
    const seq = ++lbSeqRef.current;
    const targetChainId = chainId;
    const list = PRESET_VAULTS_BY_CHAIN[targetChainId];

    setLbLoading(true);
    setLbWarnings([]);
    setLbProgress({ done: 0, total: list.length, current: list[0]?.name ?? "" });

    const collected: VaultRecord[] = [];
    const warns: string[] = [];
    let nextIdx = 0;
    let doneCount = 0;

    async function worker() {
      while (nextIdx < list.length) {
        if (lbSeqRef.current !== seq) return;
        const v = list[nextIdx++];
        try {
          const rec = await vaultCache.getOrFetch(targetChainId, v.address, (cid, addr) =>
            fetchVaultFromMorpho(cid, addr),
          );
          collected.push(rec);
        } catch (err) {
          warns.push(`${v.name}: ${err instanceof Error ? err.message : String(err)}`);
        }
        doneCount += 1;
        if (lbSeqRef.current === seq) {
          setLbProgress({ done: doneCount, total: list.length, current: v.name });
        }
      }
    }

    await Promise.all(
      Array.from({ length: Math.min(LEADERBOARD_CONCURRENCY, list.length) }, () => worker()),
    );

    if (lbSeqRef.current !== seq) return;
    setLbRecordsByChain((prev) => ({ ...prev, [targetChainId]: collected }));
    setLbWarnings(warns);
    setLbLoading(false);
  };

  // Re-score cached leaderboard records instantly when sliders change
  const leaderboardRows: LeaderboardRow[] = useMemo(() => {
    const recs = lbRecordsByChain[chainId];
    if (!recs || recs.length === 0) return [];
    const presetByAddr = new Map(chainVaults.map((v) => [v.address.toLowerCase(), v]));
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

  const apyDisplay = useMemo(() => (record ? formatApy(record.apyMeta) : "N/A"), [record]);
  const tvlDisplay = useMemo(() => (record ? formatTvlUsd(record.apyMeta.tvlUsd) : "N/A"), [record]);

  return (
    <div className="app-shell">
      <Sidebar
        lang={lang}
        t={t}
        chainId={chainId}
        onSelectChain={handleSelectChain}
        chainVaults={chainVaults}
        selectedVaultKey={selectedVaultKey}
        onSelectVaultKey={(val) => {
          setSelectedVaultKey(val);
          if (val === CUSTOM_VAULT_SENTINEL) {
            setCustomInput(chainVaults[0].address);
            setSubmittedCustomAddr(chainVaults[0].address);
          }
        }}
        isCustomMode={isCustomMode}
        customInput={customInput}
        onChangeCustomInput={setCustomInput}
        onSubmitCustomAddr={setSubmittedCustomAddr}
        oracleDriftPct={oracleDriftPct}
        onChangeOracleDriftPct={setOracleDriftPct}
        collateralShockPct={collateralShockPct}
        onChangeCollateralShockPct={setCollateralShockPct}
        topNExit={topNExit}
        onChangeTopNExit={setTopNExit}
        utilBandPct={utilBandPct}
        onChangeUtilBandPct={setUtilBandPct}
        gasGwei={gasGwei}
        onChangeGasGwei={setGasGwei}
      />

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
                  <div className="vault-banner">
                    <div className="vault-banner-top">
                      <strong>
                        {t.activeVaultPrefix}: {activeVaultDisplayName}
                      </strong>
                      <span className="badge badge-accent">{chainName}</span>
                      <span className="badge">
                        {record.snapshot.loanSymbol || selectedPreset?.asset}
                      </span>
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

                  <ScorecardSection
                    scorecard={analysis.scorecard}
                    apyDisplay={apyDisplay}
                    tvlDisplay={tvlDisplay}
                    lang={lang}
                    t={t}
                  />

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

                  <MarketsTable record={record} utilBandPct={utilBandPct} t={t} />

                  <DetectorSection
                    snapshot={record.snapshot}
                    results={analysis.results}
                    cascadeSweep={analysis.cascadeSweep}
                    oracleSweep={analysis.oracleSweep}
                    lang={lang}
                    t={t}
                  />
                </>
              )}
            </>
          )}

          {activeTab === "compare" && (
            <LeaderboardTab
              chainName={chainName}
              vaultCount={chainVaults.length}
              loading={lbLoading}
              progress={lbProgress}
              warnings={lbWarnings}
              rows={leaderboardRows}
              lang={lang}
              t={t}
              onRun={handleRunLeaderboard}
              onSelectVault={(addr) => {
                setSelectedVaultKey(addr);
                setActiveTab("single");
              }}
            />
          )}

          <footer className="footer">{t.footer}</footer>
        </div>
      </main>
    </div>
  );
}
