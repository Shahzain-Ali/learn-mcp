import { handler } from "./server";

// The Worker's entry point: every request goes to the MCP handler in server.ts.
export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
