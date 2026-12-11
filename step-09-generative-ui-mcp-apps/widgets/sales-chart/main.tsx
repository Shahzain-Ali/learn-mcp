import { useState } from "react";
import { createRoot } from "react-dom/client";
import { useWidget } from "../shared/use-widget";
import { monthLabel, num, pkr } from "../shared/format";
import type { SummaryResult } from "../shared/types";

// ---------------------------------------------------------------------------
// SalesChart: the screen for get_sales_summary. A plain SVG bar chart (no
// chart library, so the widget stays small): one bar per month, product or
// customer, sized by revenue. A toggle shows the same numbers as a table,
// for screen readers and for anyone who wants exact figures.
// ---------------------------------------------------------------------------

const BAR = 22; // px per bar
const GAP = 8;
const LABEL_W = 150;
const CHART_W = 560;

type Bar = { label: string; revenue: number; orders: number; units: number };

function bars(data: SummaryResult): Bar[] {
  return data.rows.map((row) => ({
    label:
      data.group_by === "month"
        ? monthLabel(String(row.month))
        : String(data.group_by === "product" ? row.product : row.customer),
    revenue: Number(row.revenue_pkr ?? 0),
    orders: Number(row.orders ?? 0),
    units: Number(row.units ?? 0),
  }));
}

function SalesChart() {
  const { error, data, toolError } = useWidget<SummaryResult>("Stockroom sales chart");
  const [asTable, setAsTable] = useState(false);

  if (error) return <p className="error">Could not connect to the chat app: {error.message}</p>;
  if (toolError) return <p className="error">{toolError}</p>;
  if (!data) return <p className="status">Loading sales…</p>;

  const rows = bars(data);
  const max = Math.max(1, ...rows.map((r) => r.revenue));
  const plotW = CHART_W - LABEL_W - 90; // room for the value label on the right
  const height = rows.length * (BAR + GAP);
  const period = `${data.from ?? "the start"} to ${data.to ?? "today"}`;
  const title = `Revenue by ${data.group_by}, ${period}`;

  return (
    <main>
      <h1>{title}</h1>
      <p className="sub">
        Total {pkr(data.total.revenue_pkr)} · {num(data.total.orders)} orders · {num(data.total.units)} units
        {data.rows_left_out ? ` · ${num(data.rows_left_out)} more ${data.group_by}(s) not shown` : ""}
      </p>
      <div className="row">
        <button onClick={() => setAsTable(!asTable)} aria-pressed={asTable}>
          {asTable ? "Show chart" : "Show table"}
        </button>
      </div>
      <div className="spacer" />
      {rows.length === 0 && <p className="status">No sales in this period.</p>}
      {rows.length > 0 && !asTable && (
        <div className="scroll">
          <svg viewBox={`0 0 ${CHART_W} ${height}`} width="100%" role="img" aria-label={`${title}. Use "Show table" for the numbers.`}>
            {rows.map((r, i) => {
              const y = i * (BAR + GAP);
              const w = Math.max(2, (r.revenue / max) * plotW);
              return (
                <g key={`${r.label}-${i}`}>
                  <title>{`${r.label}: ${pkr(r.revenue)}, ${num(r.orders)} orders, ${num(r.units)} units`}</title>
                  <text x={LABEL_W - 6} y={y + BAR / 2} textAnchor="end" dominantBaseline="middle" fontSize="12" fill="var(--fg)">
                    {r.label.length > 22 ? `${r.label.slice(0, 21)}…` : r.label}
                  </text>
                  <rect x={LABEL_W} y={y} width={w} height={BAR} rx="3" fill="var(--accent)" />
                  <text x={LABEL_W + w + 6} y={y + BAR / 2} dominantBaseline="middle" fontSize="12" fill="var(--muted)">
                    {pkr(r.revenue)}
                  </text>
                </g>
              );
            })}
          </svg>
        </div>
      )}
      {rows.length > 0 && asTable && (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">{data.group_by[0]!.toUpperCase() + data.group_by.slice(1)}</th>
                <th scope="col" className="num">Orders</th>
                <th scope="col" className="num">Units</th>
                <th scope="col" className="num">Revenue (PKR)</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={`${r.label}-${i}`}>
                  <td>{r.label}</td>
                  <td className="num">{num(r.orders)}</td>
                  <td className="num">{num(r.units)}</td>
                  <td className="num">{pkr(r.revenue)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<SalesChart />);
