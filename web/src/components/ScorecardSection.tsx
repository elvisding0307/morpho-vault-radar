import { ShieldAlert } from "lucide-react";
import type { UIText } from "../data/i18n";
import { DIMENSION_META } from "../engine/scoring";
import type { Lang, VaultScorecard } from "../engine/types";
import { HexagonRadar } from "./HexagonRadar";

interface Props {
  scorecard: VaultScorecard;
  apyDisplay: string;
  tvlDisplay: string;
  lang: Lang;
  t: UIText;
}

export function ScorecardSection({ scorecard, apyDisplay, tvlDisplay, lang, t }: Props) {
  const caps = lang === "zh" ? scorecard.capsTriggeredZh : scorecard.capsTriggeredEn;
  const notes = lang === "zh" ? scorecard.notesZh : scorecard.notesEn;
  const hasCap = caps.length > 0;
  const borderCol = hasCap ? "#ef4444" : scorecard.gradeColor;
  const bgCol = hasCap
    ? "rgba(239,68,68,0.08)"
    : scorecard.totalScore >= 85
      ? "rgba(16,185,129,0.08)"
      : "rgba(245,158,11,0.08)";
  const gradeTxt = lang === "zh" ? scorecard.gradeLabelZh : scorecard.gradeLabelEn;

  const capSuffix = hasCap
    ? lang === "zh"
      ? `（已触发红线封顶，原始加权分 ${scorecard.rawWeightedScore.toFixed(1)}）`
      : ` (hard cap applied; raw weighted score ${scorecard.rawWeightedScore.toFixed(1)})`
    : "";

  return (
    <section className="card">
      <h2 className="section-heading">{t.scoreHeader}</h2>
      <div className="score-grid" style={{ marginTop: 14 }}>
        <div>
          <div className="score-kpis">
            <div className="mini-kpi">
              <div className="mini-kpi-label">{t.safetyScore}</div>
              <div className="mini-kpi-val" style={{ color: scorecard.gradeColor }}>
                {scorecard.totalScore.toFixed(1)}
                <span style={{ fontSize: 12, color: "var(--text-muted)" }}> / 100</span>
              </div>
            </div>
            <div className="mini-kpi">
              <div className="mini-kpi-label">{t.riskGrade}</div>
              <div className="mini-kpi-val" style={{ color: scorecard.gradeColor }}>
                {lang === "zh" ? `${scorecard.grade} 级` : `Grade ${scorecard.grade}`}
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

          <div className="grade-strip" style={{ borderLeftColor: scorecard.gradeColor }}>
            {scorecard.grade} · {gradeTxt}
            {capSuffix}
          </div>

          <div className="dim-bars">
            {DIMENSION_META.map((meta) => {
              const score = scorecard.dimensions[meta.key];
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
                        backgroundColor: scorecard.gradeColor,
                      }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <HexagonRadar scorecard={scorecard} lang={lang} rulesTitle={t.rulesTitle} />
      </div>

      <div
        className="diag-card"
        style={{
          border: `1.5px solid ${borderCol}`,
          borderLeft: `6px solid ${borderCol}`,
          background: bgCol,
        }}
      >
        <div className="diag-head">
          <span
            style={{
              fontSize: 15,
              fontWeight: 700,
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
            }}
          >
            <ShieldAlert size={16} color={borderCol} />
            {t.deductionsTitle}
          </span>
          <span className="diag-pill" style={{ background: borderCol }}>
            {scorecard.totalScore.toFixed(1)} / 100 · {scorecard.grade} ({gradeTxt})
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
    </section>
  );
}
