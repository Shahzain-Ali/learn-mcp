// npm run build:widgets
// Bundles each widget in widgets/<name>/main.tsx into ONE self-contained HTML
// file, widgets/dist/<name>.html: React, the MCP Apps client and the shared
// CSS are all inlined. A widget runs in a sandboxed iframe whose default
// content security policy blocks every outside script, stylesheet and font,
// so nothing may be loaded from a CDN. The Worker imports these files as text
// (src/widgets.ts). `npm test`, `npm run dev` and `npm run deploy` run this first.
//
// esbuild is the same bundler Wrangler uses for the Worker, so this adds no
// new build tool.
import { build } from "esbuild";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const WIDGETS = ["orders-table", "sales-chart", "order-form", "task-status"] as const;

// A size budget, so a widget can't quietly grow. Most of each file is React
// (react-dom ~205 KB) and the MCP Apps client with its zod schemas (~600 KB);
// the widgets' own code is a few KB. The host fetches each file once and
// caches it, and the tool RESULTS (the data) stay small and paged.
const MAX_BYTES = 1024 * 1024;

const css = readFileSync("widgets/shared/styles.css", "utf8");
mkdirSync("widgets/dist", { recursive: true });

for (const name of WIDGETS) {
  const result = await build({
    entryPoints: [`widgets/${name}/main.tsx`],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: "es2022",
    jsx: "automatic",
    minify: true,
    legalComments: "none",
    define: { "process.env.NODE_ENV": '"production"' },
    tsconfig: "widgets/tsconfig.json",
  });
  // "</script" inside the code would end the inline <script> early.
  const js = result.outputFiles[0]!.text.replaceAll("</script", "<\\/script");
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Stockroom ${name}</title>
<style>${css}</style>
</head>
<body>
<div id="root"></div>
<script>${js}</script>
</body>
</html>
`;
  const bytes = Buffer.byteLength(html);
  if (bytes > MAX_BYTES) throw new Error(`${name}.html is ${bytes} bytes, over the ${MAX_BYTES}-byte budget.`);
  writeFileSync(`widgets/dist/${name}.html`, html);
  console.log(`widgets/dist/${name}.html  ${(bytes / 1024).toFixed(0)} KB`);
}
