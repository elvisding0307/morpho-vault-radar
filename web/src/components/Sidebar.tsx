import { Hexagon, Search } from "lucide-react";
import type { UIText } from "../data/i18n";
import { CHAIN_CONFIGS, type PresetVault } from "../data/presets";
import type { Lang } from "../engine/types";

export const CUSTOM_VAULT_SENTINEL = "__CUSTOM__";

interface Props {
  lang: Lang;
  t: UIText;
  chainId: number;
  onSelectChain: (chainId: number) => void;
  chainVaults: PresetVault[];
  selectedVaultKey: string;
  onSelectVaultKey: (val: string) => void;
  isCustomMode: boolean;
  customInput: string;
  onChangeCustomInput: (val: string) => void;
  onSubmitCustomAddr: (addr: string) => void;
  oracleDriftPct: number;
  onChangeOracleDriftPct: (val: number) => void;
  collateralShockPct: number;
  onChangeCollateralShockPct: (val: number) => void;
  topNExit: number;
  onChangeTopNExit: (val: number) => void;
  utilBandPct: number;
  onChangeUtilBandPct: (val: number) => void;
  gasGwei: number;
  onChangeGasGwei: (val: number) => void;
}

export function Sidebar({
  lang,
  t,
  chainId,
  onSelectChain,
  chainVaults,
  selectedVaultKey,
  onSelectVaultKey,
  isCustomMode,
  customInput,
  onChangeCustomInput,
  onSubmitCustomAddr,
  oracleDriftPct,
  onChangeOracleDriftPct,
  collateralShockPct,
  onChangeCollateralShockPct,
  topNExit,
  onChangeTopNExit,
  utilBandPct,
  onChangeUtilBandPct,
  gasGwei,
  onChangeGasGwei,
}: Props) {
  return (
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
              onClick={() => onSelectChain(c.chainId)}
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
            onChange={(e) => onSelectVaultKey(e.target.value)}
          >
            {chainVaults.map((v) => (
              <option key={v.address} value={v.address}>
                {v.name} · {lang === "zh" ? v.tagZh : v.tagEn}
              </option>
            ))}
            <option value={CUSTOM_VAULT_SENTINEL}>{t.customOption}</option>
          </select>

          {isCustomMode && (
            <div className="custom-addr-row">
              <input
                type="text"
                className="text-input"
                value={customInput}
                placeholder={t.customPlaceholder}
                onChange={(e) => onChangeCustomInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") onSubmitCustomAddr(customInput.trim());
                }}
              />
              <button
                type="button"
                className="btn-primary"
                onClick={() => onSubmitCustomAddr(customInput.trim())}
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
              onChange={(e) => onChangeOracleDriftPct(Number(e.target.value))}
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
              onChange={(e) => onChangeCollateralShockPct(Number(e.target.value))}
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
              onChange={(e) => onChangeTopNExit(Number(e.target.value))}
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
              onChange={(e) => onChangeUtilBandPct(Number(e.target.value))}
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
              onChange={(e) => onChangeGasGwei(Number(e.target.value))}
            />
            <div className="slider-hint">{t.gasGweiHelp}</div>
          </div>
        </div>
      </div>
    </aside>
  );
}
