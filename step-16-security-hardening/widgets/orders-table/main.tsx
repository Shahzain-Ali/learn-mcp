import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { dataOf, errorOf, useWidget } from "../shared/use-widget";
import { num, pkr } from "../shared/format";
import type { OrderRow, OrdersResult } from "../shared/types";

// ---------------------------------------------------------------------------
// OrdersTable: the screen for list_orders. It shows the page of orders the
// model asked for, and a "Load more" button that calls list_orders again
// THROUGH THE HOST (app.callServerTool) with the same filters and the next
// cursor. That call carries the user's own token, so the server checks the
// company again; the widget never holds or sends a company.
// ---------------------------------------------------------------------------

function OrdersTable() {
  const { app, error, input, data, toolError } = useWidget<OrdersResult>("Stockroom orders table");
  const [orders, setOrders] = useState<OrderRow[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // A new result from the model replaces the table.
  useEffect(() => {
    if (!data) return;
    setOrders(data.orders);
    setCursor(data.next_cursor);
    setLoadError(null);
  }, [data]);

  async function loadMore() {
    if (!app || !cursor) return;
    setLoading(true);
    setLoadError(null);
    try {
      // Same filters the model used, minus its cursor, plus ours.
      const { cursor: _old, ...filters } = input ?? {};
      const result = await app.callServerTool({ name: "list_orders", arguments: { ...filters, cursor } });
      const more = dataOf<OrdersResult>(result);
      if (!more) throw new Error(errorOf(result) ?? "No orders came back.");
      setOrders((shown) => [...shown, ...more.orders]);
      setCursor(more.next_cursor);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }

  if (error) return <p className="error">Could not connect to the chat app: {error.message}</p>;
  if (toolError) return <p className="error">{toolError}</p>;
  if (!data) return <p className="status">Loading orders…</p>;

  const total = orders.reduce((sum, o) => sum + o.total_pkr, 0);
  return (
    <main>
      <h1>Orders</h1>
      <p className="sub">
        {orders.length ? `${num(orders.length)} order(s) shown, newest first · ${pkr(total)}` : "No orders match these filters."}
        {filterText(input)}
      </p>
      {orders.length > 0 && (
        <div className="scroll">
          <table>
            <caption className="sub" style={{ textAlign: "left" }}>Amounts in PKR</caption>
            <thead>
              <tr>
                <th scope="col">Date</th>
                <th scope="col">Order</th>
                <th scope="col">Customer</th>
                <th scope="col" className="num">Lines</th>
                <th scope="col" className="num">Units</th>
                <th scope="col" className="num">Total</th>
              </tr>
            </thead>
            <tbody>
              {orders.map((o) => (
                <tr key={o.order_id}>
                  <td className="num" style={{ textAlign: "left" }}>{o.order_date}</td>
                  <td>#{o.order_id}</td>
                  <td>{o.customer}</td>
                  <td className="num">{num(o.lines)}</td>
                  <td className="num">{num(o.units)}</td>
                  <td className="num">{pkr(o.total_pkr)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="spacer" />
      {cursor && (
        <button onClick={loadMore} disabled={loading || !app}>
          {loading ? "Loading…" : "Load more"}
        </button>
      )}
      {loadError && <p className="error" role="alert">{loadError}</p>}
    </main>
  );
}

function filterText(input: Record<string, unknown> | null): string {
  if (!input) return "";
  const parts: string[] = [];
  if (input.from) parts.push(`from ${String(input.from)}`);
  if (input.to) parts.push(`to ${String(input.to)}`);
  if (input.customer_id) parts.push(`customer #${String(input.customer_id)}`);
  if (input.product_id) parts.push(`product #${String(input.product_id)}`);
  return parts.length ? ` · ${parts.join(", ")}` : "";
}

createRoot(document.getElementById("root")!).render(<OrdersTable />);
