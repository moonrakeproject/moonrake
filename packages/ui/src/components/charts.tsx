import { ArrowDownRightIcon, ArrowUpRightIcon, MinusIcon } from "lucide-react";
import type * as React from "react";
import { useId, useMemo, useState } from "react";
import { cn } from "../lib/utils";

export interface ChartDatum {
  label: string;
  value: number;
}

export interface ChartSeries {
  id: string;
  label: string;
  data: readonly ChartDatum[];
  color?: string;
}

const CHART_PALETTE: readonly string[] = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
];

function seriesColor(index: number, explicit?: string): string {
  if (explicit) return explicit;
  return CHART_PALETTE[index % CHART_PALETTE.length] ?? "var(--chart-1)";
}

export interface ComputeDomainArgs {
  values: readonly number[];
  includeZero?: boolean;
}

function computeDomain({
  values,
  includeZero = true,
}: ComputeDomainArgs): { min: number; max: number } {
  const finite = values.filter((v) => Number.isFinite(v));
  if (finite.length === 0) return { min: 0, max: 1 };
  let min = Math.min(...finite);
  let max = Math.max(...finite);
  if (includeZero) {
    min = Math.min(0, min);
    max = Math.max(0, max);
  }
  if (min === max) {
    const pad = Math.abs(max) * 0.2 || 1;
    return { min: includeZero ? Math.min(0, min) : min - pad, max: max + pad };
  }
  return { min, max };
}

export interface FormatCompactNumberArgs {
  value: number;
}

function formatCompactNumber({ value }: FormatCompactNumberArgs): string {
  if (!Number.isFinite(value)) return "0";
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(1)}B`;
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  if (Number.isInteger(value)) return String(value);
  return value.toFixed(1);
}

export interface ChartPoint {
  x: number;
  y: number;
}

export interface BuildLinePathArgs {
  points: readonly ChartPoint[];
}

function buildLinePath({ points }: BuildLinePathArgs): string {
  if (points.length === 0) return "";
  return points
    .map(
      (pt, i) =>
        `${i === 0 ? "M" : "L"}${pt.x.toFixed(2)},${pt.y.toFixed(2)}`,
    )
    .join(" ");
}

export interface BuildAreaPathArgs {
  points: readonly ChartPoint[];
  baselineY: number;
}

function buildAreaPath({ points, baselineY }: BuildAreaPathArgs): string {
  if (points.length === 0) return "";
  const first = points[0];
  const last = points[points.length - 1];
  if (!first || !last) return "";
  return `${buildLinePath({ points })} L${last.x.toFixed(2)},${baselineY.toFixed(2)} L${first.x.toFixed(2)},${baselineY.toFixed(2)} Z`;
}

function normalizeSeries(
  input: readonly ChartDatum[] | readonly ChartSeries[],
  defaultLabel = "Value",
): readonly ChartSeries[] {
  if (input.length === 0) return [];
  const first = input[0];
  if (first && "data" in first) {
    return input.filter((item): item is ChartSeries => "data" in item);
  }
  const points = input.filter((item): item is ChartDatum => "value" in item);
  return [{ id: "default", label: defaultLabel, data: points }];
}

export interface BaseChartProps {
  data: readonly ChartDatum[] | readonly ChartSeries[];
  height?: number;
  valueFormatter?: (value: number) => string;
  showGrid?: boolean;
  showLegend?: boolean;
  emptyMessage?: string;
  className?: string;
}

const VIEW_WIDTH = 560;
const PAD_LEFT = 46;
const PAD_RIGHT = 14;
const PAD_TOP = 14;
const PAD_BOTTOM = 26;

function CartesianChart({
  mode,
  data,
  height = 200,
  valueFormatter,
  showGrid = true,
  showLegend,
  emptyMessage = "No data",
  className,
}: BaseChartProps & { mode: "line" | "area" }) {
  const uid = useId().replace(/:/g, "");
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);

  const series = useMemo(() => normalizeSeries(data), [data]);
  const labels = useMemo(() => {
    const primary = series[0]?.data ?? [];
    return primary.map((d) => d.label);
  }, [series]);

  const fmt = useCallbackOrDefault(valueFormatter);

  const allValues = useMemo(
    () => series.flatMap((s) => s.data.map((d) => d.value)),
    [series],
  );
  const domain = useMemo(
    () => computeDomain({ values: allValues, includeZero: mode === "area" }),
    [allValues, mode],
  );

  const plotW = VIEW_WIDTH - PAD_LEFT - PAD_RIGHT;
  const plotH = Math.max(80, height) - PAD_TOP - PAD_BOTTOM;
  const viewH = Math.max(80, height);
  const range = domain.max - domain.min || 1;

  const xFor = (idx: number) => {
    if (labels.length <= 1) return PAD_LEFT + plotW / 2;
    return PAD_LEFT + (idx / (labels.length - 1)) * plotW;
  };
  const yFor = (val: number) =>
    PAD_TOP + plotH - ((val - domain.min) / range) * plotH;

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => ({
    y: PAD_TOP + plotH * (1 - t),
    value: domain.min + range * t,
  }));

  const xTickIndices = pickTickIndices(labels.length, 6);
  const displayLegend = showLegend ?? series.length > 1;

  if (labels.length === 0) {
    return (
      <div
        data-slot={mode === "area" ? "area-chart" : "line-chart"}
        style={{ height }}
        className={cn(
          "flex items-center justify-center rounded-lg border border-border bg-surface text-xs text-muted-foreground",
          className,
        )}
      >
        {emptyMessage}
      </div>
    );
  }

  const activeLabel = hoverIndex !== null ? labels[hoverIndex] : undefined;

  return (
    <div
      data-slot={mode === "area" ? "area-chart" : "line-chart"}
      className={cn("relative flex flex-col gap-2", className)}
    >
      <div className="relative w-full">
        <svg
          viewBox={`0 0 ${VIEW_WIDTH} ${viewH}`}
          className="block w-full overflow-visible"
          style={{ height }}
          role="img"
          aria-label={mode === "area" ? "Area chart" : "Line chart"}
          onMouseLeave={() => setHoverIndex(null)}
        >
          {mode === "area" && (
            <defs>
              {series.map((s, idx) => {
                const color = seriesColor(idx, s.color);
                return (
                  <linearGradient
                    key={s.id}
                    id={`${uid}-grad-${idx}`}
                    x1="0"
                    y1="0"
                    x2="0"
                    y2="1"
                  >
                    <stop offset="0%" stopColor={color} stopOpacity="0.24" />
                    <stop offset="100%" stopColor={color} stopOpacity="0.02" />
                  </linearGradient>
                );
              })}
            </defs>
          )}

          {showGrid &&
            yTicks.map((tick, idx) => (
              <g key={idx}>
                <line
                  x1={PAD_LEFT}
                  x2={VIEW_WIDTH - PAD_RIGHT}
                  y1={tick.y}
                  y2={tick.y}
                  stroke="var(--border)"
                  strokeDasharray={idx === 0 ? undefined : "2 3"}
                />
                <text
                  x={PAD_LEFT - 8}
                  y={tick.y + 3}
                  textAnchor="end"
                  fill="var(--muted-foreground)"
                  fontSize="10"
                  fontFamily="var(--font-mono)"
                >
                  {fmt(tick.value)}
                </text>
              </g>
            ))}

          {xTickIndices.map((idx) => (
            <text
              key={idx}
              x={xFor(idx)}
              y={viewH - 6}
              textAnchor={
                idx === 0
                  ? "start"
                  : idx === labels.length - 1
                    ? "end"
                    : "middle"
              }
              fill="var(--muted-foreground)"
              fontSize="10"
              fontFamily="var(--font-mono)"
            >
              {labels[idx]}
            </text>
          ))}

          {series.map((s, sIdx) => {
            const color = seriesColor(sIdx, s.color);
            const pts = s.data.map((d, i) => ({
              x: xFor(i),
              y: yFor(d.value),
            }));
            return (
              <g key={s.id}>
                {mode === "area" && (
                  <path
                    d={buildAreaPath({
                      points: pts,
                      baselineY: PAD_TOP + plotH,
                    })}
                    fill={`url(#${uid}-grad-${sIdx})`}
                  />
                )}
                <path
                  d={buildLinePath({ points: pts })}
                  fill="none"
                  stroke={color}
                  strokeWidth="1.75"
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />
                {hoverIndex !== null && pts[hoverIndex] && (
                  <circle
                    cx={pts[hoverIndex].x}
                    cy={pts[hoverIndex].y}
                    r="3.5"
                    fill="var(--card)"
                    stroke={color}
                    strokeWidth="2"
                  />
                )}
              </g>
            );
          })}

          {hoverIndex !== null && (
            <line
              x1={xFor(hoverIndex)}
              x2={xFor(hoverIndex)}
              y1={PAD_TOP}
              y2={PAD_TOP + plotH}
              stroke="var(--border-strong)"
              strokeDasharray="2 2"
            />
          )}

          {labels.map((label, idx) => {
            const sliceW = plotW / Math.max(labels.length, 1);
            const x =
              labels.length <= 1
                ? PAD_LEFT
                : Math.max(PAD_LEFT, xFor(idx) - sliceW / 2);
            return (
              <rect
                key={`${label}-${idx}`}
                x={x}
                y={PAD_TOP}
                width={sliceW}
                height={plotH}
                fill="transparent"
                onMouseEnter={() => setHoverIndex(idx)}
              />
            );
          })}
        </svg>

        {hoverIndex !== null && activeLabel !== undefined && (
          <div className="pointer-events-none absolute top-2 right-2 z-10 rounded-md border border-border bg-popover/95 px-2.5 py-1.5 text-[11px] shadow-sm backdrop-blur-xs">
            <div className="mb-1 font-mono text-[10px] text-muted-foreground">
              {activeLabel}
            </div>
            <div className="space-y-0.5">
              {series.map((s, idx) => {
                const datum = s.data[hoverIndex];
                if (!datum) return null;
                return (
                  <div
                    key={s.id}
                    className="flex items-center justify-between gap-3"
                  >
                    <span className="flex items-center gap-1.5 text-muted-foreground">
                      <span
                        className="inline-block size-2 rounded-full"
                        style={{ backgroundColor: seriesColor(idx, s.color) }}
                      />
                      {s.label}
                    </span>
                    <span className="font-mono font-medium text-foreground tabular-nums">
                      {fmt(datum.value)}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {displayLegend && (
        <div className="flex flex-wrap items-center gap-3 px-1 text-xs text-muted-foreground">
          {series.map((s, idx) => (
            <span key={s.id} className="inline-flex items-center gap-1.5">
              <span
                className="inline-block size-2 rounded-full"
                style={{ backgroundColor: seriesColor(idx, s.color) }}
              />
              {s.label}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function useCallbackOrDefault(
  formatter?: (value: number) => string,
): (value: number) => string {
  return useMemo(
    () => formatter ?? ((v: number) => formatCompactNumber({ value: v })),
    [formatter],
  );
}

function pickTickIndices(length: number, maxTicks: number): number[] {
  if (length <= 0) return [];
  if (length <= maxTicks) {
    return Array.from({ length }, (_, i) => i);
  }
  const step = Math.ceil((length - 1) / (maxTicks - 1));
  const out: number[] = [];
  for (let i = 0; i < length; i += step) {
    out.push(i);
  }
  if (out[out.length - 1] !== length - 1) {
    out.push(length - 1);
  }
  return out;
}

export type LineChartProps = BaseChartProps;

function LineChart(props: LineChartProps) {
  return <CartesianChart {...props} mode="line" />;
}

export type AreaChartProps = BaseChartProps;

function AreaChart(props: AreaChartProps) {
  return <CartesianChart {...props} mode="area" />;
}

export type BarChartProps = BaseChartProps;

function BarChart({
  data,
  height = 200,
  valueFormatter,
  showGrid = true,
  showLegend,
  emptyMessage = "No data",
  className,
}: BarChartProps) {
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const series = useMemo(() => normalizeSeries(data), [data]);
  const labels = useMemo(
    () => (series[0]?.data ?? []).map((d) => d.label),
    [series],
  );
  const fmt = useCallbackOrDefault(valueFormatter);

  const allValues = useMemo(
    () => series.flatMap((s) => s.data.map((d) => d.value)),
    [series],
  );
  const domain = useMemo(
    () => computeDomain({ values: allValues, includeZero: true }),
    [allValues],
  );

  const plotW = VIEW_WIDTH - PAD_LEFT - PAD_RIGHT;
  const viewH = Math.max(80, height);
  const plotH = viewH - PAD_TOP - PAD_BOTTOM;
  const range = domain.max - domain.min || 1;
  const yFor = (val: number) =>
    PAD_TOP + plotH - ((val - domain.min) / range) * plotH;
  const baselineY = yFor(0);

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => ({
    y: PAD_TOP + plotH * (1 - t),
    value: domain.min + range * t,
  }));

  const xTickIndices = pickTickIndices(labels.length, 6);
  const displayLegend = showLegend ?? series.length > 1;

  if (labels.length === 0) {
    return (
      <div
        data-slot="bar-chart"
        style={{ height }}
        className={cn(
          "flex items-center justify-center rounded-lg border border-border bg-surface text-xs text-muted-foreground",
          className,
        )}
      >
        {emptyMessage}
      </div>
    );
  }

  const groupW = plotW / labels.length;
  const groupPad = Math.min(12, groupW * 0.22);
  const usableW = Math.max(4, groupW - groupPad * 2);
  const barGap = series.length > 1 ? 2 : 0;
  const barW = Math.max(
    2,
    (usableW - barGap * (series.length - 1)) / Math.max(series.length, 1),
  );
  const activeLabel = hoverIndex !== null ? labels[hoverIndex] : undefined;

  return (
    <div
      data-slot="bar-chart"
      className={cn("relative flex flex-col gap-2", className)}
    >
      <div className="relative w-full">
        <svg
          viewBox={`0 0 ${VIEW_WIDTH} ${viewH}`}
          className="block w-full overflow-visible"
          style={{ height }}
          role="img"
          aria-label="Bar chart"
          onMouseLeave={() => setHoverIndex(null)}
        >
          {showGrid &&
            yTicks.map((tick, idx) => (
              <g key={idx}>
                <line
                  x1={PAD_LEFT}
                  x2={VIEW_WIDTH - PAD_RIGHT}
                  y1={tick.y}
                  y2={tick.y}
                  stroke="var(--border)"
                  strokeDasharray={idx === 0 ? undefined : "2 3"}
                />
                <text
                  x={PAD_LEFT - 8}
                  y={tick.y + 3}
                  textAnchor="end"
                  fill="var(--muted-foreground)"
                  fontSize="10"
                  fontFamily="var(--font-mono)"
                >
                  {fmt(tick.value)}
                </text>
              </g>
            ))}

          {labels.map((label, gIdx) => {
            const gx = PAD_LEFT + gIdx * groupW;
            const isHovered = hoverIndex === gIdx;
            return (
              <g
                key={`${label}-${gIdx}`}
                onMouseEnter={() => setHoverIndex(gIdx)}
              >
                <rect
                  x={gx}
                  y={PAD_TOP}
                  width={groupW}
                  height={plotH}
                  fill={
                    isHovered
                      ? "color-mix(in oklch, var(--foreground) 4%, transparent)"
                      : "transparent"
                  }
                />
                {series.map((s, sIdx) => {
                  const datum = s.data[gIdx];
                  if (!datum) return null;
                  const bx = gx + groupPad + sIdx * (barW + barGap);
                  const vy = yFor(datum.value);
                  const y = Math.min(vy, baselineY);
                  const h = Math.max(1, Math.abs(baselineY - vy));
                  return (
                    <rect
                      key={s.id}
                      x={bx}
                      y={y}
                      width={barW}
                      height={h}
                      rx="2"
                      fill={seriesColor(sIdx, s.color)}
                      opacity={hoverIndex === null || isHovered ? 0.92 : 0.55}
                    />
                  );
                })}
              </g>
            );
          })}

          {xTickIndices.map((idx) => (
            <text
              key={idx}
              x={PAD_LEFT + idx * groupW + groupW / 2}
              y={viewH - 6}
              textAnchor="middle"
              fill="var(--muted-foreground)"
              fontSize="10"
              fontFamily="var(--font-mono)"
            >
              {labels[idx]}
            </text>
          ))}
        </svg>

        {hoverIndex !== null && activeLabel !== undefined && (
          <div className="pointer-events-none absolute top-2 right-2 z-10 rounded-md border border-border bg-popover/95 px-2.5 py-1.5 text-[11px] shadow-sm backdrop-blur-xs">
            <div className="mb-1 font-mono text-[10px] text-muted-foreground">
              {activeLabel}
            </div>
            <div className="space-y-0.5">
              {series.map((s, idx) => {
                const datum = s.data[hoverIndex];
                if (!datum) return null;
                return (
                  <div
                    key={s.id}
                    className="flex items-center justify-between gap-3"
                  >
                    <span className="flex items-center gap-1.5 text-muted-foreground">
                      <span
                        className="inline-block size-2 rounded-full"
                        style={{ backgroundColor: seriesColor(idx, s.color) }}
                      />
                      {s.label}
                    </span>
                    <span className="font-mono font-medium text-foreground tabular-nums">
                      {fmt(datum.value)}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {displayLegend && (
        <div className="flex flex-wrap items-center gap-3 px-1 text-xs text-muted-foreground">
          {series.map((s, idx) => (
            <span key={s.id} className="inline-flex items-center gap-1.5">
              <span
                className="inline-block size-2 rounded-full"
                style={{ backgroundColor: seriesColor(idx, s.color) }}
              />
              {s.label}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

export interface SparklineProps {
  data: readonly number[];
  width?: number;
  height?: number;
  color?: string;
  fill?: boolean;
  strokeWidth?: number;
  className?: string;
}

function Sparkline({
  data,
  width = 96,
  height = 28,
  color = "var(--chart-1)",
  fill = true,
  strokeWidth = 1.5,
  className,
}: SparklineProps) {
  const uid = useId().replace(/:/g, "");
  const domain = useMemo(
    () => computeDomain({ values: data, includeZero: false }),
    [data],
  );

  if (data.length === 0) {
    return (
      <svg
        data-slot="sparkline"
        width={width}
        height={height}
        className={cn("inline-block", className)}
        aria-hidden="true"
      />
    );
  }

  const pad = 2;
  const innerW = Math.max(1, width - pad * 2);
  const innerH = Math.max(1, height - pad * 2);
  const range = domain.max - domain.min || 1;
  const pts = data.map((v, i) => ({
    x:
      data.length === 1
        ? width / 2
        : pad + (i / (data.length - 1)) * innerW,
    y: pad + innerH - ((v - domain.min) / range) * innerH,
  }));

  return (
    <svg
      data-slot="sparkline"
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className={cn("inline-block shrink-0 overflow-visible", className)}
      aria-hidden="true"
    >
      {fill && (
        <defs>
          <linearGradient id={`${uid}-spark`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity="0.2" />
            <stop offset="100%" stopColor={color} stopOpacity="0" />
          </linearGradient>
        </defs>
      )}
      {fill && (
        <path
          d={buildAreaPath({ points: pts, baselineY: height - pad })}
          fill={`url(#${uid}-spark)`}
        />
      )}
      <path
        d={buildLinePath({ points: pts })}
        fill="none"
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export interface MetricCardProps extends React.ComponentProps<"div"> {
  label: string;
  value: React.ReactNode;
  delta?: string;
  trend?: "up" | "down" | "flat";
  description?: string;
  sparkline?: readonly number[];
  sparklineColor?: string;
  icon?: React.ReactNode;
}

function MetricCard({
  label,
  value,
  delta,
  trend = "flat",
  description,
  sparkline,
  sparklineColor,
  icon,
  className,
  ...props
}: MetricCardProps) {
  const trendClass =
    trend === "up"
      ? "text-severity-success-text"
      : trend === "down"
        ? "text-severity-critical-text"
        : "text-muted-foreground";

  return (
    <div
      data-slot="metric-card"
      className={cn(
        "flex flex-col justify-between gap-2 rounded-lg border border-border bg-card p-3.5",
        className,
      )}
      {...props}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-xs font-medium text-muted-foreground">
          {label}
        </span>
        {icon && (
          <span className="shrink-0 text-muted-foreground [&_svg]:size-3.5">
            {icon}
          </span>
        )}
      </div>

      <div className="flex items-end justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="truncate font-mono text-xl font-semibold tracking-tight text-foreground tabular-nums">
            {value}
          </div>
          {(delta || description) && (
            <div className="flex items-center gap-1.5 text-[11px]">
              {delta && (
                <span
                  className={cn(
                    "inline-flex items-center gap-0.5 font-medium tabular-nums",
                    trendClass,
                  )}
                >
                  {trend === "up" && <ArrowUpRightIcon className="size-3" />}
                  {trend === "down" && (
                    <ArrowDownRightIcon className="size-3" />
                  )}
                  {trend === "flat" && <MinusIcon className="size-3" />}
                  {delta}
                </span>
              )}
              {description && (
                <span className="truncate text-muted-foreground">
                  {description}
                </span>
              )}
            </div>
          )}
        </div>

        {sparkline && sparkline.length > 0 && (
          <Sparkline
            data={sparkline}
            width={80}
            height={28}
            color={sparklineColor}
          />
        )}
      </div>
    </div>
  );
}

export const chartUtils = {
  computeDomain,
  formatCompactNumber,
  buildLinePath,
  buildAreaPath,
};

export { AreaChart, BarChart, LineChart, MetricCard, Sparkline };
