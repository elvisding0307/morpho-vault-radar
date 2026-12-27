import { useState } from "react";

export interface ScatterRow {
  address: string;
  name: string;
  asset: string;
  tvlM: number;
  apyPct: number;
  score: number;
  grade: "A" | "B" | "C" | "D";
  gradeColor: string;
}

interface Props {
  title: string;
  rows: ScatterRow[];
  xLabel: string;
  yLabel: string;
  onSelectVault: (address: string) => void;
}

export function ScatterChart({ title, rows, xLabel, yLabel, onSelectVault }: Props) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const width = 880;
  const height = 340;
  const pad = { top: 24, right: 120, bottom: 44, left: 58 };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;

  const minX = 25;
  const maxX = 102;
  const maxY = Math.max(6, Math.ceil((Math.max(...rows.map((r) => r.apyPct), 5) + 1) / 2) * 2);

  const sx = (score: number) =>
    pad.left + ((Math.max(minX, Math.min(maxX, score)) - minX) / (maxX - minX)) * innerW;
  const sy = (apy: number) => pad.top + innerH - (Math.max(0, apy) / maxY) * innerH;

  const xTicks = [30, 40, 50, 60, 70, 80, 90, 100];
  const yTicks = [0, 0.25, 0.5, 0.75, 1.0].map((f) => f * maxY);
  const hovered = hoverIdx !== null ? rows[hoverIdx] : null;

  return (
    <div className="chart-card">
      <div className="chart-title">{title}</div>
      <svg viewBox={`0 0 ${width} ${height}`} style={{ width: "100%", height: "auto", display: "block" }}>
        {xTicks.map((xt) => {
          const x = sx(xt);
          return (
            <g key={xt}>
              <line x1={x} y1={pad.top} x2={x} y2={pad.top + innerH} stroke="var(--border)" strokeDasharray="3,3" />
              <text x={x} y={height - 20} textAnchor="middle" fontSize={10.5} fontFamily="var(--font-mono)" fill="var(--text-muted)">
                {xt}
              </text>
            </g>
          );
        })}

        {yTicks.map((yt, idx) => {
          const y = sy(yt);
          return (
            <g key={idx}>
              <line x1={pad.left} y1={y} x2={pad.left + innerW} y2={y} stroke="var(--border)" strokeDasharray="3,3" />
              <text x={pad.left - 8} y={y + 4} textAnchor="end" fontSize={10.5} fontFamily="var(--font-mono)" fill="var(--text-muted)">
                {yt.toFixed(1)}%
              </text>
            </g>
          );
        })}

        {rows.map((r, i) => {
          const cx = sx(r.score);
          const cy = sy(r.apyPct);
          const isHov = hoverIdx === i;
          const placeLeft = cx > width - 220;
          return (
            <g
              key={r.address}
              style={{ cursor: "pointer" }}
              onMouseEnter={() => setHoverIdx(i)}
              onMouseLeave={() => setHoverIdx(null)}
              onClick={() => onSelectVault(r.address)}
            >
              <circle
                cx={cx}
                cy={cy}
                r={isHov ? 8.5 : 6.5}
                fill={r.gradeColor}
                fillOpacity={0.88}
                stroke="var(--bg-surface)"
                strokeWidth={2}
              />
              <text
                x={placeLeft ? cx - 10 : cx + 10}
                y={cy + 3.5}
                textAnchor={placeLeft ? "end" : "start"}
                fontSize={11}
                fontWeight={isHov ? 700 : 500}
                fill="var(--text-primary)"
              >
                {r.name}
              </text>
            </g>
          );
        })}

        <text x={pad.left + innerW / 2} y={height - 3} textAnchor="middle" fontSize={11.5} fill="var(--text-muted)">
          {xLabel}
        </text>
        <text
          x={16}
          y={pad.top + innerH / 2}
          textAnchor="middle"
          fontSize={11.5}
          fill="var(--text-muted)"
          transform={`rotate(-90 16 ${pad.top + innerH / 2})`}
        >
          {yLabel}
        </text>

        {hovered && hoverIdx !== null && (() => {
          const hx = sx(hovered.score);
          const hy = sy(hovered.apyPct);
          const line1 = `${hovered.name} (${hovered.grade})`;
          const line2 = `Score ${hovered.score.toFixed(1)} · APY ${hovered.apyPct.toFixed(2)}% · $${hovered.tvlM.toFixed(1)}M`;
          const boxW = Math.min(340, Math.max(210, Math.max(line1.length, line2.length) * 6.8 + 24));
          const boxX = Math.min(width - boxW - 8, Math.max(pad.left, hx - boxW / 2));
          const boxY = Math.max(4, hy - 58);
          return (
            <g style={{ pointerEvents: "none" }}>
              <rect
                x={boxX}
                y={boxY}
                width={boxW}
                height={48}
                rx={7}
                fill="var(--center-badge)"
                stroke={hovered.gradeColor}
                strokeWidth={1.2}
              />
              <text x={boxX + 10} y={boxY + 18} fontSize={11.5} fontWeight={700} fill="#ffffff">
                {line1}
              </text>
              <text x={boxX + 10} y={boxY + 36} fontSize={11} fontFamily="var(--font-mono)" fill="#cbd5e1">
                {line2}
              </text>
            </g>
          );
        })()}
      </svg>
    </div>
  );
}
