import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  LabelList,
  Legend,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  Treemap,
  XAxis,
  YAxis,
} from 'recharts';
import { fmtDay, fmtInt, fmtPct, fmtVnd, fmtVndShort } from '../lib.js';
import { TooltipBox, resolve, useTheme } from './Charts.jsx';

// Charts of the "Chỉ số TMĐT" page. Same rules as Charts.jsx: one value axis per chart, a legend for two
// series or more, text in ink colours (never the series colour), status colours only for states.
// Animation is on for people and off for the test browser (navigator.webdriver), so snapshots stay stable.
const animate = typeof navigator === 'undefined' || !navigator.webdriver;

const axisProps = (c) => ({ tick: { fill: c['text-muted'], fontSize: 12 }, tickLine: false });

/** Tiny area under a KPI: shape only, no axes (the KPI's number is the value). */
export function Sparkline({ data, dataKey, color = 'var(--series-1)', height = 40 }) {
  const c = useTheme();
  const col = resolve(c, color);
  const id = `spark-${dataKey}`;
  return (
    <ResponsiveContainer width="100%" height={height}>
      <AreaChart data={data} margin={{ top: 4, right: 0, bottom: 0, left: 0 }}>
        <defs>
          <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={col} stopOpacity={0.35} />
            <stop offset="100%" stopColor={col} stopOpacity={0} />
          </linearGradient>
        </defs>
        <Area type="monotone" dataKey={dataKey} stroke={col} strokeWidth={2} fill={`url(#${id})`} isAnimationActive={animate} dot={false} />
      </AreaChart>
    </ResponsiveContainer>
  );
}

/**
 * Bridge from list price to net revenue: totals are full bars (series-1), what is taken away hangs
 * from the previous total (series-2). Each step is labelled with its amount.
 */
export function Waterfall({ steps, height = 300 }) {
  const c = useTheme();
  let run = 0;
  const data = steps.map((s) => {
    if (s.total) {
      run = s.value;
      return { name: s.name, base: 0, value: s.value, total: true };
    }
    run -= s.value;
    return { name: s.name, base: run, value: s.value, total: false };
  });
  return (
    <ResponsiveContainer width="100%" height={height}>
      <BarChart data={data} margin={{ top: 24, right: 8, bottom: 0, left: 0 }} barCategoryGap="22%">
        <CartesianGrid stroke={c.grid} vertical={false} />
        <XAxis dataKey="name" {...axisProps(c)} axisLine={{ stroke: c.axis }} interval={0} />
        <YAxis tickFormatter={fmtVndShort} {...axisProps(c)} axisLine={false} width={60} />
        <Tooltip
          cursor={{ fill: c.hover }}
          content={({ active, payload }) =>
            active && payload?.length ? (
              <div className="tooltip">
                <div className="tooltip-title">{payload[0].payload.name}</div>
                <div className="tooltip-value">
                  {payload[0].payload.total ? '' : '− '}
                  {fmtVnd(payload[0].payload.value)}
                </div>
              </div>
            ) : null
          }
        />
        <Bar dataKey="base" stackId="w" fill="transparent" isAnimationActive={false} />
        <Bar dataKey="value" stackId="w" radius={[4, 4, 0, 0]} isAnimationActive={animate}>
          {data.map((d) => (
            <Cell key={d.name} fill={resolve(c, d.total ? 'var(--series-1)' : 'var(--series-2)')} />
          ))}
          <LabelList
            dataKey="value"
            position="top"
            content={({ x, y, width, index }) => {
              const d = data[index];
              return (
                <text x={x + width / 2} y={y - 6} textAnchor="middle" fontSize={12} fontWeight={600} fill={c['text-primary']}>
                  {d.total ? '' : '−'}
                  {fmtVndShort(d.value)}
                </text>
              );
            }}
          />
        </Bar>
      </BarChart>
    </ResponsiveContainer>
  );
}

/**
 * Half-ring gauge for a rate. `good` says which way is good ('low' for cancel / return rates); the
 * band colours carry a word too (Tốt / Theo dõi / Cao), so colour is never alone.
 */
export function Gauge({ label, value, good = 'high', warnAt, badAt, note }) {
  const v = value === null || value === undefined ? null : Math.max(0, Math.min(1, value));
  const r = 54;
  const len = Math.PI * r;
  let tone = 'neutral';
  let word = 'Chưa có số';
  if (v !== null) {
    const bad = good === 'low' ? v >= badAt : v <= badAt;
    const warn = good === 'low' ? v >= warnAt : v <= warnAt;
    tone = bad ? 'critical' : warn ? 'warning' : 'good';
    word = bad ? (good === 'low' ? 'Cao' : 'Thấp') : warn ? 'Theo dõi' : 'Tốt';
  }
  return (
    <div className="gauge" data-testid={`gauge-${label}`}>
      <svg viewBox="0 0 132 76" role="img" aria-label={`${label}: ${v === null ? 'chưa có số' : fmtPct(v)} (${word})`}>
        <path d="M 12 70 A 54 54 0 0 1 120 70" fill="none" style={{ stroke: 'var(--grid)' }} strokeWidth="12" strokeLinecap="round" />
        {v !== null && (
          <path
            d="M 12 70 A 54 54 0 0 1 120 70"
            fill="none"
            className={`gauge-arc ${tone}`}
            strokeWidth="12"
            strokeLinecap="round"
            strokeDasharray={`${len * v} ${len}`}
          />
        )}
      </svg>
      <div className="gauge-value">{v === null ? '—' : fmtPct(v)}</div>
      <div className="gauge-label">{label}</div>
      <span className={`chip-status ${tone}`}>{word}</span>
      {note && <div className="gauge-note">{note}</div>}
    </div>
  );
}

/** Stacked daily areas whose layers add up to the whole (net + cancelled + returned = GMV). */
export function StackedDaily({ data, series, height = 300, valueFmt = fmtVnd }) {
  const c = useTheme();
  return (
    <ResponsiveContainer width="100%" height={height}>
      <AreaChart data={data} margin={{ top: 8, right: 16, bottom: 0, left: 0 }}>
        <defs>
          {series.map((s) => (
            <linearGradient key={s.key} id={`st-${s.key}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={resolve(c, s.color)} stopOpacity={0.85} />
              <stop offset="100%" stopColor={resolve(c, s.color)} stopOpacity={0.45} />
            </linearGradient>
          ))}
        </defs>
        <CartesianGrid stroke={c.grid} vertical={false} />
        <XAxis dataKey="date" tickFormatter={fmtDay} {...axisProps(c)} axisLine={{ stroke: c.axis }} minTickGap={24} />
        <YAxis tickFormatter={fmtVndShort} {...axisProps(c)} axisLine={false} width={60} />
        <Tooltip content={<TooltipBox valueFmt={valueFmt} labelFmt={(d) => `Ngày ${fmtDay(d)}`} />} cursor={{ stroke: c.axis }} />
        <Legend iconType="square" wrapperStyle={{ fontSize: 13 }} formatter={(v) => <span style={{ color: c['text-secondary'] }}>{v}</span>} />
        {series.map((s) => (
          <Area
            key={s.key}
            type="monotone"
            dataKey={s.key}
            name={s.name}
            stackId="1"
            stroke={c.surface}
            strokeWidth={1}
            fill={`url(#st-${s.key})`}
            isAnimationActive={animate}
          />
        ))}
      </AreaChart>
    </ResponsiveContainer>
  );
}

/** One series per day as bars (count) or a line (average); the title names the series. */
export function DailySingle({ data, dataKey, name, kind = 'bar', color = 'var(--series-1)', valueFmt = fmtInt, tickFmt = fmtInt, height = 200 }) {
  const c = useTheme();
  const Chart = kind === 'bar' ? BarChart : LineChart;
  return (
    <ResponsiveContainer width="100%" height={height}>
      <Chart data={data} margin={{ top: 8, right: 16, bottom: 0, left: 0 }} barCategoryGap={2}>
        <CartesianGrid stroke={c.grid} vertical={false} />
        <XAxis dataKey="date" tickFormatter={fmtDay} {...axisProps(c)} axisLine={{ stroke: c.axis }} minTickGap={24} />
        <YAxis tickFormatter={tickFmt} {...axisProps(c)} axisLine={false} width={56} />
        <Tooltip content={<TooltipBox valueFmt={valueFmt} labelFmt={(d) => `Ngày ${fmtDay(d)}`} />} cursor={kind === 'bar' ? { fill: c.hover } : { stroke: c.axis }} />
        {kind === 'bar' ? (
          <Bar dataKey={dataKey} name={name} fill={resolve(c, color)} radius={[3, 3, 0, 0]} isAnimationActive={animate} />
        ) : (
          <Line type="monotone" dataKey={dataKey} name={name} stroke={resolve(c, color)} strokeWidth={2} dot={false} connectNulls isAnimationActive={animate} />
        )}
      </Chart>
    </ResponsiveContainer>
  );
}

/** Money in above zero, money out below, per day (signed bars about one baseline). */
export function InOutBars({ data, height = 280 }) {
  const c = useTheme();
  const rows = data.map((d) => ({ ...d, out_neg: -d.out_amount }));
  return (
    <ResponsiveContainer width="100%" height={height}>
      <BarChart data={rows} stackOffset="sign" margin={{ top: 8, right: 16, bottom: 0, left: 0 }} barCategoryGap={2}>
        <CartesianGrid stroke={c.grid} vertical={false} />
        <XAxis dataKey="date" tickFormatter={fmtDay} {...axisProps(c)} axisLine={{ stroke: c.axis }} minTickGap={24} />
        <YAxis tickFormatter={(v) => fmtVndShort(Math.abs(v))} {...axisProps(c)} axisLine={false} width={60} />
        <ReferenceLine y={0} stroke={c.axis} />
        <Tooltip content={<TooltipBox valueFmt={(v) => fmtVnd(Math.abs(v))} labelFmt={(d) => `Ngày ${fmtDay(d)}`} />} cursor={{ fill: c.hover }} />
        <Legend iconType="square" wrapperStyle={{ fontSize: 13 }} formatter={(v) => <span style={{ color: c['text-secondary'] }}>{v}</span>} />
        <Bar dataKey="in_amount" name="Tiền vào" stackId="s" fill={resolve(c, 'var(--series-1)')} radius={[3, 3, 0, 0]} isAnimationActive={animate} />
        <Bar dataKey="out_neg" name="Tiền ra" stackId="s" fill={resolve(c, 'var(--series-2)')} radius={[0, 0, 3, 3]} isAnimationActive={animate} />
      </BarChart>
    </ResponsiveContainer>
  );
}

/** Vertical bars over a few named buckets (order value bands, hours of the day). */
export function BucketBars({ data, labelKey, valueKey, name, valueFmt = fmtInt, color = 'var(--series-1)', height = 220, labels = true, highlight }) {
  const c = useTheme();
  const max = Math.max(0, ...data.map((d) => d[valueKey]));
  return (
    <ResponsiveContainer width="100%" height={height}>
      <BarChart data={data} margin={{ top: labels ? 22 : 8, right: 8, bottom: 0, left: 0 }} barCategoryGap="14%">
        <CartesianGrid stroke={c.grid} vertical={false} />
        <XAxis dataKey={labelKey} {...axisProps(c)} axisLine={{ stroke: c.axis }} interval={0} />
        <YAxis tickFormatter={(v) => fmtInt(v)} {...axisProps(c)} axisLine={false} width={44} />
        <Tooltip content={<TooltipBox valueFmt={valueFmt} />} cursor={{ fill: c.hover }} />
        <Bar dataKey={valueKey} name={name} radius={[4, 4, 0, 0]} isAnimationActive={animate}>
          {data.map((d) => (
            <Cell key={d[labelKey]} fill={resolve(c, highlight && d[valueKey] === max && max > 0 ? highlight : color)} />
          ))}
          {labels && <LabelList dataKey={valueKey} position="top" formatter={(v) => (v ? fmtInt(v) : '')} style={{ fill: c['text-secondary'], fontSize: 12 }} />}
        </Bar>
      </BarChart>
    </ResponsiveContainer>
  );
}

/** Several rates per category, side by side on one percent axis (all series share the unit). */
export function RateBars({ data, labelKey, series, height = 240 }) {
  const c = useTheme();
  return (
    <ResponsiveContainer width="100%" height={height}>
      <BarChart data={data} margin={{ top: 22, right: 8, bottom: 0, left: 0 }} barCategoryGap="24%" barGap={4}>
        <CartesianGrid stroke={c.grid} vertical={false} />
        <XAxis dataKey={labelKey} {...axisProps(c)} axisLine={{ stroke: c.axis }} />
        <YAxis tickFormatter={(v) => fmtPct(v, 0)} {...axisProps(c)} axisLine={false} width={44} domain={[0, 1]} />
        <Tooltip content={<TooltipBox valueFmt={(v) => fmtPct(v)} />} cursor={{ fill: c.hover }} />
        <Legend iconType="square" wrapperStyle={{ fontSize: 13 }} formatter={(v) => <span style={{ color: c['text-secondary'] }}>{v}</span>} />
        {series.map((s) => (
          <Bar key={s.key} dataKey={s.key} name={s.name} fill={resolve(c, s.color)} radius={[4, 4, 0, 0]} isAnimationActive={animate}>
            <LabelList dataKey={s.key} position="top" formatter={(v) => fmtPct(v, 0)} style={{ fill: c['text-secondary'], fontSize: 11 }} />
          </Bar>
        ))}
      </BarChart>
    </ResponsiveContainer>
  );
}

// hex helpers for the treemap (SVG fills cannot use color-mix)
const hex = (h) => {
  const m = /^#?([0-9a-f]{6})$/i.exec((h || '').trim());
  if (!m) return [128, 128, 128];
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
export function mix(a, b, t) {
  const [x, y] = [hex(a), hex(b)];
  return `rgb(${x.map((v, i) => Math.round(v + (y[i] - v) * t)).join(', ')})`;
}

/** Category treemap: area = revenue, one hue light -> dark by rank; every tile names itself. */
export function CategoryTreemap({ data, height = 300 }) {
  const c = useTheme();
  const rows = data.filter((d) => d.revenue > 0);
  const max = Math.max(1, ...rows.map((d) => d.revenue));
  const items = rows.map((d) => ({ ...d, name: d.category, size: d.revenue, t: 0.25 + 0.75 * (d.revenue / max) }));
  const Content = ({ x, y, width, height: h, name, size, t }) => {
    if (width <= 0 || h <= 0 || name === undefined) return null;
    const dark = t > 0.55;
    const ink = dark ? '#ffffff' : c['text-primary'];
    return (
      <g>
        <rect x={x} y={y} width={width} height={h} rx={6} fill={mix(c.surface, c['series-1'], t)} stroke={c.surface} strokeWidth={3} />
        {width > 64 && h > 34 && (
          <>
            <text x={x + 10} y={y + 20} fontSize={13} fontWeight={600} fill={ink}>
              {String(name).length > width / 8 ? `${String(name).slice(0, Math.max(3, Math.floor(width / 8) - 1))}…` : name}
            </text>
            {h > 50 && (
              <text x={x + 10} y={y + 38} fontSize={12} fill={ink} opacity={0.85}>
                {fmtVndShort(size)} ₫
              </text>
            )}
          </>
        )}
      </g>
    );
  };
  return (
    <ResponsiveContainer width="100%" height={height}>
      <Treemap data={items} dataKey="size" nameKey="name" isAnimationActive={false} content={<Content />}>
        <Tooltip
          content={({ active, payload }) =>
            active && payload?.length ? (
              <div className="tooltip">
                <div className="tooltip-title">{payload[0].payload.name}</div>
                <div className="tooltip-value">{fmtVnd(payload[0].payload.size)}</div>
                <div className="muted">
                  {fmtInt(payload[0].payload.units)} sản phẩm · {fmtInt(payload[0].payload.orders)} đơn
                </div>
              </div>
            ) : null
          }
        />
      </Treemap>
    </ResponsiveContainer>
  );
}

/** Two money series per day on one axis (payments vs refunds). */
export function TwoLines({ data, series, height = 220 }) {
  const c = useTheme();
  return (
    <ResponsiveContainer width="100%" height={height}>
      <LineChart data={data} margin={{ top: 8, right: 16, bottom: 0, left: 0 }}>
        <CartesianGrid stroke={c.grid} vertical={false} />
        <XAxis dataKey="date" tickFormatter={fmtDay} {...axisProps(c)} axisLine={{ stroke: c.axis }} minTickGap={24} />
        <YAxis tickFormatter={fmtVndShort} {...axisProps(c)} axisLine={false} width={60} />
        <Tooltip content={<TooltipBox valueFmt={fmtVnd} labelFmt={(d) => `Ngày ${fmtDay(d)}`} />} cursor={{ stroke: c.axis }} />
        <Legend iconType="plainline" wrapperStyle={{ fontSize: 13 }} formatter={(v) => <span style={{ color: c['text-secondary'] }}>{v}</span>} />
        {series.map((s) => (
          <Line key={s.key} type="monotone" dataKey={s.key} name={s.name} stroke={resolve(c, s.color)} strokeWidth={2} dot={false} isAnimationActive={animate} />
        ))}
      </LineChart>
    </ResponsiveContainer>
  );
}
