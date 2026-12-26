import { useState } from "react";
import { createRoot } from "react-dom/client";
import { dataOf, errorOf, useWidget } from "../shared/use-widget";
import { pkr } from "../shared/format";
import type { CreatedOrder, OrderFormResult } from "../shared/types";

// ---------------------------------------------------------------------------
// OrderForm: the screen for open_order_form. The user picks a customer and
// products, sees the total at today's list prices, and presses "Create order".
// That button is the user's confirmation; the form then calls create_order
// THROUGH THE HOST (app.callServerTool). The call carries the user's own
// token, so the server resolves the company from it, checks the membership
// again, and row-level security refuses another company's customer or
// product. The form sends only ids and quantities, never a company.
// ---------------------------------------------------------------------------

type Line = { key: number; product_id: number | ""; quantity: number };
const MAX_LINES = 20; // create_order's own limit

function OrderForm() {
  const { app, error, data, toolError } = useWidget<OrderFormResult>("Stockroom order form");
  const [customerId, setCustomerId] = useState<number | "">("");
  const [lines, setLines] = useState<Line[]>([{ key: 1, product_id: "", quantity: 1 }]);
  const [approval, setApproval] = useState<{ token: string; selection: string } | null>(null);
  const [answer, setAnswer] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedOrder | null>(null);

  if (error) return <p className="error">Could not connect to the chat app: {error.message}</p>;
  if (toolError) return <p className="error">{toolError}</p>;
  if (!data) return <p className="status">Loading the order form…</p>;

  const price = (id: number | "") => data.products.find((p) => p.product_id === id)?.list_price_pkr ?? 0;
  const chosen = lines.filter((l): l is Line & { product_id: number } => l.product_id !== "");
  const total = chosen.reduce((sum, l) => sum + price(l.product_id) * l.quantity, 0);
  const duplicate = new Set(chosen.map((l) => l.product_id)).size !== chosen.length;
  const badQuantity = chosen.some((l) => !Number.isInteger(l.quantity) || l.quantity < 1 || l.quantity > 10_000);
  const ready = customerId !== "" && chosen.length > 0 && !duplicate && !badQuantity && !saving && Boolean(app);

  const update = (key: number, change: Partial<Line>) =>
    setLines((all) => all.map((l) => (l.key === key ? { ...l, ...change } : l)));

  const args = { customer_id: customerId, items: chosen.map(l => ({ product_id: l.product_id, quantity: l.quantity })) };
  const selection = JSON.stringify(args);
  const reviewing = approval?.selection === selection;

  async function submit() {
    if (!app || !ready) return;
    setSaving(true);
    setSaveError(null);
    try {
      const result = await app.callServerTool({
        name: "create_order",
        arguments: reviewing ? { ...args, confirmation: { token: approval.token, answer } } : args,
      });
      const token = result._meta?.confirmationToken;
      setAnswer("");
      setApproval(null);
      if (typeof token === "string") {
        setApproval({ token, selection });
        return;
      }
      const order = dataOf<CreatedOrder>(result);
      if (!order) throw new Error(errorOf(result) ?? "The order was not created.");
      setCreated(order);
      // Tell the model quietly, so it knows the order exists if the user asks
      // about it next. Not every host supports this, so a failure is ignored.
      app
        .updateModelContext({
          content: [{ type: "text", text: `The user created order ${order.order_id} for customer ID ${customerId} with the order form, total ${order.total_pkr} PKR.` }],
        })
        .catch(() => {});
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  function reset() {
    setCreated(null);
    setCustomerId("");
    setLines([{ key: Date.now(), product_id: "", quantity: 1 }]);
  }

  if (created) {
    return (
      <main>
        <h1 className="ok">Order #{created.order_id} created</h1>
        <p className="sub">
          {created.customer} · {created.order_date} · {pkr(created.total_pkr)}
        </p>
        <ul>
          {created.items.map((i) => (
            <li key={i.product}>
              {i.quantity} × {i.product} = {pkr(i.line_total_pkr)}
            </li>
          ))}
        </ul>
        <button onClick={reset}>Start another order</button>
      </main>
    );
  }

  return (
    <main>
      <h1>New order</h1>
      <p className="sub">
        Dated today, {data.today}. Prices are today's list prices (PKR).
        {data.lists_cut ? " Only the first 200 customers and products are listed." : ""}
      </p>
      <label htmlFor="customer">Customer</label>
      <div className="row">
        <select id="customer" value={customerId} onChange={(e) => setCustomerId(e.target.value ? Number(e.target.value) : "")}>
          <option value="">Choose a customer…</option>
          {data.customers.map((c) => (
            <option key={c.customer_id} value={c.customer_id}>
              {c.name}
              {c.city ? `, ${c.city}` : ""}
            </option>
          ))}
        </select>
      </div>
      <div className="spacer" />
      <table>
        <thead>
          <tr>
            <th scope="col">Product</th>
            <th scope="col" className="num">Quantity</th>
            <th scope="col" className="num">Line total</th>
            <th scope="col"><span style={{ position: "absolute", left: -9999 }}>Remove</span></th>
          </tr>
        </thead>
        <tbody>
          {lines.map((l, i) => (
            <tr key={l.key}>
              <td>
                <select
                  aria-label={`Product ${i + 1}`}
                  value={l.product_id}
                  onChange={(e) => update(l.key, { product_id: e.target.value ? Number(e.target.value) : "" })}
                >
                  <option value="">Choose a product…</option>
                  {data.products.map((p) => (
                    <option key={p.product_id} value={p.product_id}>
                      {p.name} ({pkr(p.list_price_pkr)})
                    </option>
                  ))}
                </select>
              </td>
              <td className="num">
                <input
                  aria-label={`Quantity ${i + 1}`}
                  type="number"
                  min={1}
                  max={10000}
                  step={1}
                  value={l.quantity}
                  style={{ width: 90 }}
                  onChange={(e) => update(l.key, { quantity: Number(e.target.value) })}
                />
              </td>
              <td className="num">{l.product_id === "" ? "—" : pkr(price(l.product_id) * l.quantity)}</td>
              <td>
                {lines.length > 1 && (
                  <button aria-label={`Remove line ${i + 1}`} onClick={() => setLines(lines.filter((x) => x.key !== l.key))}>
                    ✕
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="spacer" />
      <div className="row">
        <button
          onClick={() => setLines([...lines, { key: Date.now(), product_id: "", quantity: 1 }])}
          disabled={lines.length >= MAX_LINES}
        >
          Add product
        </button>
        <strong style={{ marginLeft: "auto" }}>Total {pkr(total)}</strong>
      </div>
      {duplicate && <p className="error">Each product may appear once: add the quantities together instead.</p>}
      {badQuantity && <p className="error">Quantities must be whole numbers from 1 to 10,000.</p>}
      <div className="spacer" />
      {reviewing && <label>Check the customer and quantities, then type CREATE_ORDER
        <input value={answer} onChange={e => setAnswer(e.target.value)} />
      </label>}
      <button className="primary" onClick={submit} disabled={!ready || (reviewing && answer !== "CREATE_ORDER")}>
        {saving ? "Checking…" : reviewing ? "Create order" : "Review order"}
      </button>
      {saveError && <p className="error" role="alert">{saveError}</p>}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<OrderForm />);
