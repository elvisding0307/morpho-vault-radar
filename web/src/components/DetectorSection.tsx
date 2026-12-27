import { ChevronDown, ChevronRight } from "lucide-react";
import { useState } from "react";
import { DETECTOR_LABELS_ZH, type UIText } from "../data/i18n";
import { formatDetectorZh } from "../engine/detectors";
import type { DetectorResult, Lang, VaultSnapshot } from "../engine/types";
import { SweepChart, type SweepPoint } from "./SweepChart";

interface Props {
  snapshot: VaultSnapshot;
  results: DetectorResult[];
  cascadeSweep: SweepPoint[];
  oracleSweep: SweepPoint[];
  lang: Lang;
  t: UIText;
}

export function DetectorSection({
  snapshot,
  results,
  cascadeSweep,
  oracleSweep,
  lang,
  t,
}: Props) {
  const [openDetectors, setOpenDetectors] = useState<Record<string, boolean>>({});

  return (
    <>
      <section>
        <h2 className="section-heading" style={{ marginBottom: 12 }}>
          {t.riskHeader}
        </h2>
        <div className="detector-grid">
          {results.map((r) => {
            const label = lang === "zh" ? DETECTOR_LABELS_ZH[r.name] : r.name;
            return (
              <div key={r.name} className="detector-kpi">
                <div className="detector-kpi-title">{label}</div>
                <div className="detector-kpi-num">{(r.headlineMetric * 100).toFixed(1)}%</div>
              </div>
            );
          })}
        </div>
      </section>

      <section>
        <h2 className="section-heading" style={{ marginBottom: 12 }}>
          {t.sweepHeader}
        </h2>
        <div className="charts-grid">
          <SweepChart
            title={t.sweepCascade}
            points={cascadeSweep}
            xLabel={t.chartShockX}
            yLabel={t.chartFracY}
            color="#3b82f6"
          />
          <SweepChart
            title={t.sweepOracle}
            points={oracleSweep}
            xLabel={t.chartDriftX}
            yLabel={t.chartFracY}
            color="#ef4444"
          />
        </div>
      </section>

      <section>
        <h2 className="section-heading" style={{ marginBottom: 12 }}>
          {t.findingsHeader}
        </h2>
        <div className="accordion-list">
          {results.map((r) => {
            const isOpen = !!openDetectors[r.name];
            const label =
              lang === "zh" ? `${DETECTOR_LABELS_ZH[r.name]} (${r.name})` : r.name;
            const explanation =
              lang === "zh" ? formatDetectorZh(r, snapshot) : r.interpretation;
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
                    <pre className="json-pre">{JSON.stringify(r.evidence, null, 2)}</pre>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>
    </>
  );
}
