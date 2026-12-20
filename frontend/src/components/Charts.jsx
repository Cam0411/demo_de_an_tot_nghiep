import {
  Bar,
  BarChart,
  CartesianGrid,
  LabelList,
  Legend,
  Cell,
  Line,
  LineChart,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { useEffect, useState } from 'react';
import { THEME_EVENT, fmtDay, fmtInt, fmtPct, fmtVnd, fmtVndShort } from '../lib.js';

// SVG presentation attributes (fill="…", stroke="…") cannot use CSS var(), so the theme tokens from
// styles.css are resolved to real colours here and re-read when the OS or the nav toggle switches light/dark.
const TOKENS = ['text-primary', 'text-muted', 'text-secondary', 'grid', 'axis', 'surface', 'page', 'hover', 'series-1', 'series-2', 'series-3', 'series-4', 'series-5', 'good', 'warning', 'serious', 'critical', 'neutral'];
function readTokens() {
  const cs = getComputedStyle(document.documentElement);
  return Object.fromEntries(TOKENS.map((t) => [t, cs.getPropertyValue(`--${t}`).trim()]));
}
export function useTheme() {
  const [c, setC] = useState(readTokens);
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const on = () => setC(readTokens());
    mq.addEventListener('change', on);
    window.addEventListener(THEME_EVENT, on); // the nav toggle
    return () => {
      mq.removeEventListener('change', on);
      window.removeEventListener(THEME_EVENT, on);
    };
  }, []);
  return c;
}
export const resolve = (c, color) => (color && color.startsWith('var(--') ? c[color.slice(6, -1)] : color);

export function TooltipBox({ active, payload, label, valueFmt, labelFmt }) {
  if (!active || !payload?.length) return null;
  return (
    <div className="tooltip">
      <div className="tooltip-title">{labelFmt ? labelFmt(label) : label}</div>
      {payload.map((p) => (
        <div key={p.dataKey} className="tooltip-row">
          <span className="swatch" style={{ background: p.color }} />
          <span className="tooltip-name">{p.name}</span>
          <span className="tooltip-value">{valueFmt(p.value)}</span>
        </div>
      ))}
    </div>
  );
}

/** Multi-series daily line chart on ONE value axis (all series share the unit). */
export function DailyLines({ data, series, valueFmt = fmtVnd, tickFmt = fmtVndShort, height = 280 }) {
  const c = useTheme();
  const axisTick = { fill: c['text-muted'], fontSize: 12 };
  const grid = { stroke: c.grid, vertical: false };
  return (
    <ResponsiveContainer width="100%" height={height}>
      <LineChart data={data} margin={{ top: 8, right: 16, bottom: 0, left: 0 }}>
        <CartesianGrid {...grid} />
        <XAxis dataKey="date" tickFormatter={fmtDay} tick={axisTick} axisLine={{ stroke: c.axis }} tickLine={false} minTickGap={24} />
        <YAxis tickFormatter={tickFmt} tick={axisTick} axisLine={false} tickLine={false} width={64} />
        <Tooltip
          content={<TooltipBox valueFmt={valueFmt} labelFmt={(d) => `Ngày ${fmtDay(d)}`} />}
          cursor={{ stroke: c.axis, strokeWidth: 1 }}
        />
        {series.length > 1 && <Legend iconType="plainline" wrapperStyle={{ fontSize: 13, color: c['text-secondary'] }} />}
        {series.map((s) => (
          <Line
            key={s.key}
            type="linear"
            dataKey={s.key}
            name={s.name}
            stroke={resolve(c, s.color)}
            strokeWidth={2}
            dot={false}
            activeDot={{ r: 5, stroke: c.surface, strokeWidth: 2 }}
            isAnimationActive={false}
          />
        ))}
      </LineChart>
    </ResponsiveContainer>
  );
}

/** Single-series daily bars (title names the series: no legend). */
export function DailyBars({ data, dataKey, name, color = 'var(--series-1)', valueFmt = fmtInt, height = 220 }) {
  const c = useTheme();
  const axisTick = { fill: c['text-muted'], fontSize: 12 };
  const grid = { stroke: c.grid, vertical: false };
  return (
    <ResponsiveContainer width="100%" height={height}>
      <BarChart data={data} margin={{ top: 8, right: 16, bottom: 0, left: 0 }} barCategoryGap={2}>
        <CartesianGrid {...grid} />
        <XAxis dataKey="date" tickFormatter={fmtDay} tick={axisTick} axisLine={{ stroke: c.axis }} tickLine={false} minTickGap={24} />
        <YAxis tickFormatter={(v) => fmtInt(v)} tick={axisTick} axisLine={false} tickLine={false} width={52} />
        <Tooltip content={<TooltipBox valueFmt={valueFmt} labelFmt={(d) => `Ngày ${fmtDay(d)}`} />} cursor={{ fill: c.hover }} />
        <Bar dataKey={dataKey} name={name} fill={resolve(c, color)} radius={[4, 4, 0, 0]} isAnimationActive={false} />
      </BarChart>
    </ResponsiveContainer>
  );
}

/** Ranked horizontal bars with a direct value label at the end of each bar. */
export function RankedBars({ data, labelKey, valueKey, name, valueFmt = fmtVnd, labelFmt = fmtVndShort, color = 'var(--series-1)' }) {
  const c = useTheme();
  const height = Math.max(120, data.length * 34 + 16);
  return (
    <ResponsiveContainer width="100%" height={height}>
      <BarChart data={data} layout="vertical" margin={{ top: 4, right: 56, bottom: 4, left: 0 }} barCategoryGap={6}>
        <XAxis type="number" hide />
        <YAxis
          type="category"
          dataKey={labelKey}
          width={190}
          tick={{ fill: c['text-secondary'], fontSize: 13 }}
          axisLine={{ stroke: c.axis }}
          tickLine={false}
          tickFormatter={(v) => (String(v).length > 26 ? `${String(v).slice(0, 25)}…` : v)}
        />
        <Tooltip content={<TooltipBox valueFmt={valueFmt} />} cursor={{ fill: c.hover }} />
        <Bar dataKey={valueKey} name={name} fill={resolve(c, color)} radius={[0, 4, 4, 0]} isAnimationActive={false}>
          <LabelList dataKey={valueKey} position="right" formatter={labelFmt} style={{ fill: c['text-secondary'], fontSize: 12 }} />
        </Bar>
      </BarChart>
    </ResponsiveContainer>
  );
}

/**
 * Donut for a share of a whole (≤ 5 slices). Slices are separated by a 2px surface gap; the legend
 * beside it carries label + count + % so identity never depends on colour alone.
 */
export function Donut({ parts, centerValue, centerLabel, valueFmt = fmtInt, size = 168, label }) {
  const c = useTheme();
  const total = parts.reduce((s, p) => s + p.value, 0);
  const data = parts.filter((p) => p.value > 0);
  return (
    <div className="donut" data-testid={label ? `donut-${label}` : undefined}>
      <div className="donut-plot" style={{ width: size, height: size }} role="img"
        aria-label={parts.map((p) => `${p.label} ${fmtPct(total ? p.value / total : 0)}`).join(', ')}>
        <ResponsiveContainer width="100%" height="100%">
          <PieChart>
            <Pie data={data.length ? data : [{ label: '—', value: 1 }]} dataKey="value" nameKey="label"
              innerRadius="64%" outerRadius="100%" startAngle={90} endAngle={-270}
              stroke={c.surface} strokeWidth={2} isAnimationActive={false}>
              {(data.length ? data : [{ color: 'var(--grid)' }]).map((p, i) => (
                <Cell key={p.label || i} fill={resolve(c, p.color) || c.grid} />
              ))}
            </Pie>
            {data.length > 0 && (
              <Tooltip
                content={({ active, payload }) =>
                  active && payload?.length ? (
                    <div className="tooltip">
                      <div className="tooltip-row">
                        <span className="swatch" style={{ background: payload[0].payload.fill }} />
                        <span className="tooltip-name">{payload[0].name}</span>
                        <span className="tooltip-value">
                          {valueFmt(payload[0].value)} · {fmtPct(total ? payload[0].value / total : 0)}
                        </span>
                      </div>
                    </div>
                  ) : null
                }
              />
            )}
          </PieChart>
        </ResponsiveContainer>
        <div className="donut-center">
          <strong>{centerValue ?? valueFmt(total)}</strong>
          {centerLabel && <span>{centerLabel}</span>}
        </div>
      </div>
      <ul className="split-legend donut-legend">
        {parts.map((p) => (
          <li key={p.label}>
            <span className="swatch-dot" style={{ background: p.color }} />
            <span>{p.label}</span>
            <strong>{valueFmt(p.value)}</strong>
            <span className="muted">{fmtPct(total ? p.value / total : 0)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Cohort retention heatmap: one row per first-order month, one column per month since.
 * Sequential single hue (series-1 mixed into the surface, light -> dark); the value is printed in
 * every cell, so the colour only reinforces what is written.
 */
export function CohortHeatmap({ cohorts, months }) {
  const cols = Array.from({ length: Math.max(months, 1) }, (_, k) => k);
  return (
    <div className="table-wrap">
      <table className="cohort" data-testid="cohort">
        <thead>
          <tr>
            <th>Tháng mua đầu</th>
            <th className="r">Khách mới</th>
            {cols.map((k) => (
              <th key={k} className="c">{k === 0 ? 'Tháng 0' : `+${k}`}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {cohorts.map((row) => {
            const byK = new Map(row.cells.map((x) => [x.k, x]));
            return (
              <tr key={row.cohort}>
                <td className="strong">{row.cohort.split('-').reverse().join('/')}</td>
                <td className="r">{fmtInt(row.size)}</td>
                {cols.map((k) => {
                  const cell = byK.get(k);
                  if (!cell) return <td key={k} className="cohort-cell empty" aria-label="chưa tới" />;
                  const mix = Math.round(10 + cell.pct * 80);
                  return (
                    <td key={k} className={`cohort-cell${cell.pct >= 0.5 ? ' dark' : ''}`}
                      style={{ background: `color-mix(in srgb, var(--series-1) ${mix}%, var(--surface))` }}
                      title={`${row.cohort} · +${k} tháng: ${fmtInt(cell.customers)} khách (${fmtPct(cell.pct)})`}>
                      {k === 0 ? fmtInt(cell.customers) : fmtPct(cell.pct, 0)}
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
