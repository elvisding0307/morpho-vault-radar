import type { UIText } from "../data/i18n";
import { DIMENSION_META } from "../engine/scoring";
import type { DimensionKey, Lang } from "../engine/types";
import { ScatterChart, type ScatterRow } from "./ScatterChart";

export interface LeaderboardRow extends ScatterRow {
  t3Pct: number;
  dimensions: Record<DimensionKey, number>;
}

interface Props {
  chainName: string;
  vaultCount: number;
  loading: boolean;
  progress: { done: number; total: number; current: string };
  warnings: string[];
  rows: LeaderboardRow[];
  lang: Lang;
  t: UIText;
  onRun: () => void;
  onSelectVault: (address: string) => void;
}

export function LeaderboardTab({
  chainName,
  vaultCount,
  loading,
  progress,
  warnings,
  rows,
  lang,
  t,
  onRun,
  onSelectVault,
}: Props) {
  return (
    <>
      <div className="card">
        <p style={{ marginTop: 0, color: "var(--text-secondary)" }}>
          {t.compareIntro(chainName, vaultCount)}
        </p>
        <button
          type="button"
          className="btn-primary"
          disabled={loading}
          data-testid="run-leaderboard-btn"
          onClick={onRun}
        >
          {loading && (
            <span className="spinner" style={{ width: 14, height: 14, borderWidth: 2 }} />
          )}
          {t.compareBtn(chainName, vaultCount)}
        </button>
      </div>

      {loading && (
        <div className="progress-box">
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13 }}>
            <span>
              {t.compareLoading(chainName)} ({progress.done}/{progress.total} ·{" "}
              {progress.current})
            </span>
            <span className="mono">
              {progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0}%
            </span>
          </div>
          <div className="progress-track">
            <div
              className="progress-fill"
              style={{
                width: `${progress.total > 0 ? (progress.done / progress.total) * 100 : 0}%`,
              }}
            />
          </div>
        </div>
      )}

      {warnings.length > 0 && (
        <div className="error-banner">
          <div>{warnings.join(" · ")}</div>
        </div>
      )}

      {rows.length > 0 && (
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
                  {rows.map((row) => (
                    <tr
                      key={row.address}
                      style={{ cursor: "pointer" }}
                      onClick={() => onSelectVault(row.address)}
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
            rows={rows}
            xLabel={t.compareColScore}
            yLabel={t.compareColApy}
            onSelectVault={onSelectVault}
          />
        </>
      )}
    </>
  );
}
