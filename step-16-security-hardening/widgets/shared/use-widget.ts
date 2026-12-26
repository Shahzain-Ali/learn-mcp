import { useState } from "react";
import { useApp, useHostStyles, type App } from "@modelcontextprotocol/ext-apps/react";
import type { CallToolResult } from "@modelcontextprotocol/client";

// ---------------------------------------------------------------------------
// The one hook every widget uses. It connects to the host (Claude, ChatGPT,
// ...) with the standard MCP Apps client, nothing host-specific, and keeps:
//   input   the arguments the model called the tool with
//   result  the tool's result (the same structuredContent the model sees)
// It also applies the host's theme, colours and fonts, so the widget looks
// at home in light and dark mode.
// ---------------------------------------------------------------------------

export type WidgetState<T> = {
  app: App | null;
  error: Error | null;
  input: Record<string, unknown> | null;
  data: T | null;
  /** The tool's error text, when the tool call failed (isError). */
  toolError: string | null;
};

export function useWidget<T>(name: string): WidgetState<T> {
  const [input, setInput] = useState<Record<string, unknown> | null>(null);
  const [result, setResult] = useState<CallToolResult | null>(null);
  const { app, error } = useApp({
    appInfo: { name, version: "1.0.0" },
    capabilities: {},
    autoResize: true, // the iframe grows and shrinks with the content
    // Handlers go on BEFORE the connection, so the first result isn't missed.
    onAppCreated: (created) => {
      created.ontoolinput = (params) => setInput(params.arguments ?? {});
      created.ontoolresult = (params) => setResult(params);
    },
  });
  useHostStyles(app, app?.getHostContext());
  return { app, error, input, data: dataOf<T>(result), toolError: errorOf(result) };
}

export function dataOf<T>(result: CallToolResult | null): T | null {
  if (!result || result.isError) return null;
  return (result.structuredContent as T | undefined) ?? null;
}

export function errorOf(result: CallToolResult | null): string | null {
  if (!result?.isError) return null;
  const first = result.content?.[0];
  return first && first.type === "text" ? first.text : "The tool call failed.";
}
