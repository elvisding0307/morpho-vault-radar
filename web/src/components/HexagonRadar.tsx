import { HelpCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { DIMENSION_META } from "../engine/scoring";
import type { Lang, VaultScorecard } from "../engine/types";

interface Props {
  scorecard: VaultScorecard;
  lang: Lang;
  rulesTitle: string;
}

export function HexagonRadar({ scorecard, lang, rulesTitle }: Props) {
  const [openRules, setOpenRules] = useState(false);
  const popRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!openRules) return;
    const onDocClick = (e: MouseEvent) => {
      if (popRef.current && !popRef.current.contains(e.target as Node)) {
        setOpenRules(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [openRules]);

  const width = 460;
  const height = 390;
  const cx = width / 2;
  const cy = height / 2 + 4;
  const radius = 122;
  const n = 6;

  const polarPoint = (idx: number, frac: number): [number, number] => {
    const angle = -Math.PI / 2 + (idx * 2 * Math.PI) / n;
    return [cx + radius * frac * Math.cos(angle), cy + radius * frac * Math.sin(angle)];
  };

  const ringStr = (frac: number) =>
    Array.from({ length: n }, (_, i) => polarPoint(i, frac).map((v) => v.toFixed(1)).join(",")).join(" ");

  const scores = DIMENSION_META.map((m) => scorecard.dimensions[m.key]);
  const dataPoints = scores.map((s, i) => polarPoint(i, Math.max(0.05, s / 100)));
  const dataPoly = dataPoints.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");

  return (
    <div className="radar-panel" ref={popRef}>
      <button
        type="button"
        className="icon-btn rules-btn"
        title={rulesTitle}
        aria-label={rulesTitle}
        onClick={() => setOpenRules((v) => !v)}
      >
        <HelpCircle size={17} />
      </button>

      {openRules && (
        <div className="rules-popover">
          {lang === "zh" ? (
            <>
              <div style={{ fontWeight: 700, marginBottom: 6 }}>📐 六维权重与红线封顶规则</div>
              <div style={{ fontWeight: 600 }}>1. 六维权重（满分 100）</div>
              <div>抗预言机穿仓 20% · 流动性 20% · 抵押物品质 20%</div>
              <div>抗暴跌清算 15% · 借款人安全垫 15% · 存户分散度 10%</div>
              <div style={{ fontWeight: 600, marginTop: 8 }}>2. 抵押物分层基准</div>
              <div>T1 蓝筹 (100)：ETH / BTC / 主流稳定币 / 黄金</div>
              <div>T2 衍生 (78)：USDe / sUSDe / syrupUSDC 等</div>
              <div>T3 套娃/RWA (52)：Pendle PT / 链上美股 / 未知合约</div>
              <div style={{ fontWeight: 600, marginTop: 8 }}>3. 一票否决红线（封顶）</div>
              <div>市场利用率 &gt; 100% → ≤ 40 分</div>
              <div>预言机冻结坏账 &gt; 5% → ≤ 60 分</div>
              <div>大户撤资排期 &gt; 50% → ≤ 65 分</div>
            </>
          ) : (
            <>
              <div style={{ fontWeight: 700, marginBottom: 6 }}>📐 6D Weights &amp; Hard Red-Line Caps</div>
              <div style={{ fontWeight: 600 }}>1. Dimension Weights</div>
              <div>Oracle Safety 20% · Liquidity 20% · Collateral 20%</div>
              <div>Crash Buffer 15% · LTV Margin 15% · Diversification 10%</div>
              <div style={{ fontWeight: 600, marginTop: 8 }}>2. Collateral Tiers</div>
              <div>T1 (100): Blue-chip ETH / BTC / Majors / Gold</div>
              <div>T2 (78): Established yield-bearing derivatives</div>
              <div>T3 (52): Pendle PT / RWA / Unknown contracts</div>
              <div style={{ fontWeight: 600, marginTop: 8 }}>3. Hard Red-Line Caps</div>
              <div>Market util &gt; 100% → cap 40</div>
              <div>Oracle bad debt &gt; 5% → cap 60</div>
              <div>Exit rationing &gt; 50% → cap 65</div>
            </>
          )}
        </div>
      )}

      <svg
        viewBox={`0 0 ${width} ${height}`}
        style={{ width: "100%", maxWidth: 460, height: "auto", display: "block" }}
        role="img"
        aria-label="6-Dimension Vault Risk Hexagon Radar"
      >
        {[0.2, 0.4, 0.6, 0.8, 1.0].map((frac) => (
          <polygon
            key={frac}
            points={ringStr(frac)}
            fill={frac === 1.0 ? "rgba(148,163,184,0.06)" : "none"}
            stroke="var(--radar-grid)"
            strokeWidth={frac === 1.0 ? 1.5 : 1}
          />
        ))}

        {Array.from({ length: n }, (_, i) => {
          const [vx, vy] = polarPoint(i, 1.0);
          return (
            <line
              key={i}
              x1={cx}
              y1={cy}
              x2={vx}
              y2={vy}
              stroke="var(--radar-grid)"
              strokeWidth={1}
              strokeDasharray="3,3"
            />
          );
        })}

        <polygon
          points={dataPoly}
          fill={scorecard.gradeColor}
          fillOpacity={0.22}
          stroke={scorecard.gradeColor}
          strokeWidth={2.5}
          strokeLinejoin="round"
        />

        {DIMENSION_META.map((meta, i) => {
          const [px, py] = dataPoints[i];
          let [lx, ly] = polarPoint(i, 1.19);
          let anchor: "middle" | "start" | "end" = "middle";
          let dyName = -14;
          let dyScore = 3;
          if (i === 3) {
            dyName = 12;
            dyScore = 29;
          } else if (i === 1 || i === 2) {
            anchor = "start";
            dyName = -2;
            dyScore = 15;
            lx += 5;
          } else if (i === 4 || i === 5) {
            anchor = "end";
            dyName = -2;
            dyScore = 15;
            lx -= 5;
          }
          const label = lang === "zh" ? meta.labelZh : meta.labelEn;
          const scoreVal = scores[i];

          return (
            <g key={meta.key}>
              <circle
                cx={px}
                cy={py}
                r={4.5}
                fill={scorecard.gradeColor}
                stroke="var(--bg-surface)"
                strokeWidth={1.8}
              />
              <text
                x={lx}
                y={ly + dyName}
                textAnchor={anchor}
                fontSize={12.5}
                fontWeight={600}
                fill="var(--text-primary)"
              >
                {label}
              </text>
              <text
                x={lx}
                y={ly + dyScore}
                textAnchor={anchor}
                fontSize={11.5}
                fontWeight={700}
                fontFamily="var(--font-mono)"
                fill={scorecard.gradeColor}
              >
                {Math.round(scoreVal)} / 100
              </text>
            </g>
          );
        })}

        <circle
          cx={cx}
          cy={cy}
          r={27}
          fill="var(--center-badge)"
          stroke={scorecard.gradeColor}
          strokeWidth={2.2}
        />
        <text
          x={cx}
          y={cy - 1}
          textAnchor="middle"
          fontSize={17}
          fontWeight={700}
          fontFamily="var(--font-mono)"
          fill="#ffffff"
        >
          {Math.round(scorecard.totalScore)}
        </text>
        <text
          x={cx}
          y={cy + 15}
          textAnchor="middle"
          fontSize={11}
          fontWeight={700}
          fontFamily="var(--font-mono)"
          fill={scorecard.gradeColor}
        >
          {scorecard.grade}
        </text>
      </svg>
    </div>
  );
}
