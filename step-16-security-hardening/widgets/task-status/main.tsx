import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { dataOf, errorOf, useWidget } from "../shared/use-widget";
import { monthLabel, num, pkr } from "../shared/format";

// ---------------------------------------------------------------------------
// TaskStatus (step 14): the screen for generate_sales_report. While the report
// is being built it shows a progress bar and what the run is doing; when it is
// done it shows the report: totals, revenue by month as plain SVG bars, and
// the top products and customers.
//
// Its data is the tool's result. In an app with MCP tasks that result arrives
// when the task completes (the app followed it with tasks/get). In an app
// without tasks it is the "started" answer with a run_id, so the widget asks
// get_report_status THROUGH THE HOST (app.callServerTool) every 2 seconds
// until the report is finished. That call carries the user's own token, so
// the server checks the company again; the widget never holds a company.
// ---------------------------------------------------------------------------

type Summary = {
  orders: number;
  units: number;
  revenue_pkr: number;
  period?: { from: string; to: string; months: number };
  by_month: { month: string; orders: number; revenue_pkr: number }[];
  top_products: { product: string; units: number; revenue_pkr: number }[];
  top_customers: { customer: string; city: string; orders: number; revenue_pkr: number }[];
};

type Report = {
  run_id: string;
  status: string;
  progress: number;
  stage?: string;
  reason?: string | null;
  period: { from: string; months: number };
  summary: Summary | null;
};

const POLL_MS = 2000;
/** Stop asking after 15 minutes; the model can still check with get_report_status. */
const POLL_LIMIT = 450;
const UNFINISHED = ["running", "awaiting_confirmation", "awaiting_approval"];

function TaskStatus() {
  const { app, error, data, toolError } = useWidget<Report>("Stockroom report status");
  const [report, setReport] = useState<Report | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);

  useEffect(() => setReport(data), [data]);

  // Follow an unfinished report through get_report_status.
  const runId = report?.run_id;
  const unfinished = report ? UNFINISHED.includes(report.status) : false;
  useEffect(() => {
    if (!app || !runId || !unfinished) return;
    let tries = 0;
    let stopped = false;
    const timer = setInterval(async () => {
      if (stopped || ++tries > POLL_LIMIT) return clearInterval(timer);
      try {
        const result = await app.callServerTool({ name: "get_report_status", arguments: { run_id: runId } });
        const next = dataOf<Report>(result);
        if (!next) throw new Error(errorOf(result) ?? "No status came back.");
        setPollError(null);
        setReport(next);
      } catch (e) {
        setPollError(e instanceof Error ? e.message : String(e));
      }
    }, POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [app, runId, unfinished]);

  if (error) return <p className="error">Could not connect to the chat app: {error.message}</p>;
  if (toolError) return <p className="error">{toolError}</p>;
  if (!report) return <p className="status">Starting the report…</p>;

  const title = `Sales report: ${report.period.months} month${report.period.months === 1 ? "" : "s"} from ${monthLabel(report.period.from)}`;

  if (unfinished) {
    const waiting = report.status === "awaiting_confirmation";
    return (
      <main>
        <h1>{title}</h1>
        <p className="sub">{waiting ? "Waiting for you to confirm the report's size in the chat." : (report.stage ?? "Building…")}</p>
        <div
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={report.progress}
          aria-label="Report progress"
          style={{ background: "var(--bg-alt)", borderRadius: "var(--radius)", height: 12, overflow: "hidden" }}
        >
          <div style={{ width: `${report.progress}%`, background: "var(--accent)", height: "100%", transition: "width .4s" }} />
        </div>
        <p className="status">{report.progress}%</p>
        {pollError && <p className="error">Couldn't check the report just now: {pollError}</p>}
      </main>
    );
  }

  if (report.status !== "completed" && report.status !== "published") {
    return (
      <main>
        <h1>{title}</h1>
        <p className={report.status === "failed" ? "error" : "status"}>
          {report.status === "cancelled" ? "Cancelled. " : "Not finished. "}
          {report.reason ?? ""}
        </p>
      </main>
    );
  }

  const s = report.summary!;
  const max = Math.max(1, ...s.by_month.map((m) => m.revenue_pkr));
  const BAR = 18;
  const GAP = 6;
  const LABEL_W = 80;
  const W = 560;
  const plotW = W - LABEL_W - 100;
  return (
    <main>
      <h1>{title}</h1>
      <p className="sub">
        Total {pkr(s.revenue_pkr)} · {num(s.orders)} orders · {num(s.units)} units
      </p>
      <div className="scroll">
        <svg viewBox={`0 0 ${W} ${s.by_month.length * (BAR + GAP)}`} width="100%" role="img" aria-label="Revenue by month. The tables below list the top products and customers.">
          {s.by_month.map((m, i) => {
            const y = i * (BAR + GAP);
            const w = Math.max(2, (m.revenue_pkr / max) * plotW);
            return (
              <g key={m.month}>
                <title>{`${monthLabel(m.month)}: ${pkr(m.revenue_pkr)}, ${num(m.orders)} orders`}</title>
                <text x={LABEL_W - 6} y={y + BAR / 2} textAnchor="end" dominantBaseline="middle" fontSize="12" fill="var(--fg)">
                  {monthLabel(m.month)}
                </text>
                <rect x={LABEL_W} y={y} width={w} height={BAR} rx="3" fill="var(--accent)" />
                <text x={LABEL_W + w + 6} y={y + BAR / 2} dominantBaseline="middle" fontSize="12" fill="var(--muted)">
                  {pkr(m.revenue_pkr)}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
      <div className="spacer" />
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th scope="col">Top products</th>
              <th scope="col" className="num">Units</th>
              <th scope="col" className="num">Revenue</th>
            </tr>
          </thead>
          <tbody>
            {s.top_products.slice(0, 5).map((p) => (
              <tr key={p.product}>
                <td>{p.product}</td>
                <td className="num">{num(p.units)}</td>
                <td className="num">{pkr(p.revenue_pkr)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="spacer" />
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th scope="col">Top customers</th>
              <th scope="col" className="num">Orders</th>
              <th scope="col" className="num">Revenue</th>
            </tr>
          </thead>
          <tbody>
            {s.top_customers.slice(0, 5).map((c) => (
              <tr key={`${c.customer}-${c.city}`}>
                <td>
                  {c.customer}, {c.city}
                </td>
                <td className="num">{num(c.orders)}</td>
                <td className="num">{pkr(c.revenue_pkr)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<TaskStatus />);
