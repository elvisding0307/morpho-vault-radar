import { useState } from "react";

export interface SweepPoint {
  dropPct: number; // positive integer, e.g. 2..50
  label: string; // "-2%"
  value: number; // 0..1
}

interface Props {
  title: string;
  points: SweepPoint[];
  xLabel: string;
  yLabel: string;
  color: string;
}

export function SweepChart({ title, points, xLabel, yLabel, color }: Props) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const width = 520;
  const height = 250;
  const pad = { top: 20, right: 20, bottom: 42, left: 52 };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;

  const minX = points[0]?.dropPct ?? 0;
  const maxX = points[points.length - 1]?.dropPct ?? 50;
  const maxVal = Math.max(0.1, ...points.map((p) => p.value));
  const yMax = Math.min(1, Math.ceil(maxVal * 10) / 10);

  const sx = (x: number) =>
    pad.left + ((x - minX) / Math.max(1, maxX - minX)) * innerW;
  const sy = (y: number) => pad.top + innerH - (y / Math.max(0.01, yMax)) * innerH;

  const linePath = points
    .map((p, i) => `${i === 0 ? "M" : "L"}${sx(p.dropPct).toFixed(1)},${sy(p.value).toFixed(1)}`)
    .join(" ");

  const areaPath =
    points.length > 0
      ? `${linePath} L${sx(points[points.length - 1].dropPct).toFixed(1)},${(pad.top + innerH).toFixed(1)} L${sx(points[0].dropPct).toFixed(1)},${(pad.top + innerH).toFixed(1)} Z`
      : "";

  const yTicks = [0, 0.25, 0.5, 0.75, 1.0].map((f) => f * yMax);
  const hovered = hoverIdx !== null ? points[hoverIdx] : null;

  return (
    <div className="chart-card">
      <div className="chart-title">{title}</div>
      <svg viewBox={`0 0 ${width} ${height}`} style={{ width: "100%", height: "auto", display: "block" }}>
        {yTicks.map((yt, idx) => {
          const y = sy(yt);
          return (
            <g key={idx}>
              <line
                x1={pad.left}
                y1={y}
                x2={width - pad.right}
                y2={y}
                stroke="var(--border)"
                strokeDasharray="3,3"
              />
              <text
                x={pad.left - 8}
                y={y + 4}
                textAnchor="end"
                fontSize={10.5}
                fontFamily="var(--font-mono)"
                fill="var(--text-muted)"
              >
                {Math.round(yt * 100)}%
              </text>
            </g>
          );
        })}

        <path d={areaPath} fill={color} fillOpacity={0.12} />
        <path d={linePath} fill="none" stroke={color} strokeWidth={2.4} strokeLinejoin="round" />

        {points.map((p, i) => {
          const cx = sx(p.dropPct);
          const cy = sy(p.value);
          const isHov = hoverIdx === i;
          return (
            <g key={p.dropPct}>
              <text
                x={cx}
                y={height - 18}
                textAnchor="middle"
                fontSize={10.5}
                fontFamily="var(--font-mono)"
                fill="var(--text-muted)"
              >
                {p.dropPct}%
              </text>
              <circle
                cx={cx}
                cy={cy}
                r={isHov ? 6 : 4}
                fill={color}
                stroke="var(--bg-surface)"
                strokeWidth={1.8}
                style={{ cursor: "pointer" }}
                onMouseEnter={() => setHoverIdx(i)}
                onMouseLeave={() => setHoverIdx(null)}
              />
            </g>
          );
        })}

        <text
          x={pad.left + innerW / 2}
          y={height - 2}
          textAnchor="middle"
          fontSize={11}
          fill="var(--text-muted)"
        >
          {xLabel}
        </text>
        <text
          x={14}
          y={pad.top + innerH / 2}
          textAnchor="middle"
          fontSize={11}
          fill="var(--text-muted)"
          transform={`rotate(-90 14 ${pad.top + innerH / 2})`}
        >
          {yLabel}
        </text>

        {hovered && hoverIdx !== null && (() => {
          const hx = sx(hovered.dropPct);
          const hy = sy(hovered.value);
          const boxW = 112;
          const boxX = Math.min(width - pad.right - boxW, Math.max(pad.left, hx - boxW / 2));
          const boxY = Math.max(4, hy - 44);
          return (
            <g style={{ pointerEvents: "none" }}>
              <rect
                x={boxX}
                y={boxY}
                width={boxW}
                height={34}
                rx={6}
                fill="var(--center-badge)"
                stroke={color}
                strokeWidth={1}
              />
              <text
                x={boxX + boxW / 2}
                y={boxY + 14}
                textAnchor="middle"
                fontSize={10.5}
                fontFamily="var(--font-mono)"
                fill="#cbd5e1"
              >
                {hovered.label}
              </text>
              <text
                x={boxX + boxW / 2}
                y={boxY + 28}
                textAnchor="middle"
                fontSize={11.5}
                fontWeight={700}
                fontFamily="var(--font-mono)"
                fill="#ffffff"
              >
                {(hovered.value * 100).toFixed(2)}%
              </text>
            </g>
          );
        })()}
      </svg>
    </div>
  );
}
