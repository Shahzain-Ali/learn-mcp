import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
// Each widget is ONE self-contained HTML file (React, the MCP Apps client and
// the CSS all inlined), built by `npm run build:widgets` from widgets/ into
// widgets/dist/. Wrangler imports .html files as text (the "rules" in
// wrangler.jsonc), so the HTML ships inside the Worker: no second host, no CDN.
import ordersTableHtml from "../widgets/dist/orders-table.html";
import salesChartHtml from "../widgets/dist/sales-chart.html";
import orderFormHtml from "../widgets/dist/order-form.html";
import taskStatusHtml from "../widgets/dist/task-status.html";

// ---------------------------------------------------------------------------
// MCP Apps (step 9): the screens. A tool points to one of these ui:// URIs in
// its _meta.ui.resourceUri; a host that supports MCP Apps reads the resource
// and shows it in a sandboxed iframe, then hands the tool's result to it.
// Hosts without MCP Apps ignore all this and show the tool's text instead.
//
// The widgets hold no data and no company: they are the same file for every
// company. The data arrives in the tool result, which runTool already scoped
// to the caller's company, and any tool a widget calls goes back through
// /mcp with the user's own token, so the server checks the company again.
// ---------------------------------------------------------------------------

export const WIDGETS = {
  ordersTable: { uri: "ui://stockroom/orders-table.html", title: "Orders table", html: ordersTableHtml },
  salesChart: { uri: "ui://stockroom/sales-chart.html", title: "Sales chart", html: salesChartHtml },
  orderForm: { uri: "ui://stockroom/order-form.html", title: "Order form", html: orderFormHtml },
  // Step 14: a report task's progress, then the finished report.
  taskStatus: { uri: "ui://stockroom/task-status.html", title: "Report status", html: taskStatusHtml },
} as const;

/** The _meta a tool needs to show a widget. */
export const showWidget = (widget: keyof typeof WIDGETS) => ({ ui: { resourceUri: WIDGETS[widget].uri } });

export function registerWidgets(server: McpServer): void {
  for (const { uri, title, html } of Object.values(WIDGETS)) {
    registerAppResource(
      server,
      title,
      uri,
      {
        description: `Stockroom ${title.toLowerCase()} (an MCP Apps screen).`,
        // No csp field: the widgets load nothing from outside (everything is
        // inlined), so the host's default block-all policy is exactly right.
        _meta: { ui: { prefersBorder: true } },
      },
      async () => ({ contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text: html }] }),
    );
  }
}
