// The tools' structuredContent, as the widgets read it. These mirror the
// outputSchema of each tool in src/order-tools.ts (the widgets are bundled
// for the browser, so they don't import server code); test/widgets.test.ts
// checks the real results still have these fields.

export type OrderRow = {
  order_id: number;
  order_date: string;
  customer_id: number;
  customer: string;
  lines: number;
  units: number;
  total_pkr: number;
};
export type OrdersResult = { orders: OrderRow[]; next_cursor: string | null };

export type SummaryResult = {
  group_by: "month" | "product" | "customer";
  from: string | null;
  to: string | null;
  total: { orders: number; units: number; revenue_pkr: number };
  rows: Record<string, string | number>[];
  rows_left_out: number;
};

export type OrderFormResult = {
  today: string;
  customers: { customer_id: number; name: string; city: string | null }[];
  products: { product_id: number; name: string; list_price_pkr: number }[];
  lists_cut: boolean;
};

export type CreatedOrder = {
  order_id: number;
  order_date: string;
  customer: string;
  items: { product: string; quantity: number; line_total_pkr: number }[];
  total_pkr: number;
};
