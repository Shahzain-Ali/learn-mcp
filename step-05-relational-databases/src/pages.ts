// ---------------------------------------------------------------------------
// The two pages a person sees while Claude or ChatGPT connects:
//   /login   sign in, or create an account (which also creates their company)
//   /consent allow or deny this app access to their sales data
//
// Better Auth sends the browser here with a SIGNED copy of the OAuth request in
// the query string. The page script sends that back as `oauth_query`, and
// Better Auth checks the signature before continuing the flow, so the page
// can't be used to change where the code is sent.
//
// The HTML is static and the script is served from /auth-pages.js, so a strict
// Content-Security-Policy can forbid inline scripts. Anything from the query
// (like the client's name) is shown with textContent, never as HTML.
// ---------------------------------------------------------------------------

const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

const STYLE = `body{font-family:system-ui,sans-serif;max-width:26rem;margin:3rem auto;padding:0 1rem;color:#222}
h1{font-size:1.4rem}form{display:grid;gap:.6rem;margin-bottom:1.5rem}input,button{font:inherit;padding:.5rem}
button{cursor:pointer}#error{color:#b00020;min-height:1.2em}small{color:#555}`;

const page = (title: string, body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · Stockroom sales</title><style>${STYLE}</style></head><body>${body}
<p id="error" role="alert"></p><script src="/auth-pages.js"></script></body></html>`;

const LOGIN_HTML = page(
  "Sign in",
  `<h1>Sign in to Stockroom sales</h1>
<form id="sign-in"><input name="email" type="email" placeholder="Email" autocomplete="email" required>
<input name="password" type="password" placeholder="Password" autocomplete="current-password" required minlength="10">
<button>Sign in</button></form>
<h1>New here? Create an account</h1>
<form id="sign-up"><input name="name" placeholder="Your name" autocomplete="name" required maxlength="80">
<input name="email" type="email" placeholder="Email" autocomplete="email" required>
<input name="password" type="password" placeholder="Password (10+ characters)" autocomplete="new-password" required minlength="10">
<button>Create account</button><small>A personal company is created for you, with you as its admin.</small></form>`,
);

const CONSENT_HTML = page(
  "Allow access",
  `<h1>Allow <span id="client"></span> to read your sales data?</h1>
<p>It will be able to read <b>your company's</b> sales data (it can't change it), and see your company's members if you are an admin.</p>
<p><small>Requested scopes: <span id="scopes"></span></small></p>
<button id="allow">Allow</button> <button id="deny">Deny</button>`,
);

// Runs in the browser. Plain JS, no build step.
const SCRIPT = `
const oauthQuery = location.search.slice(1);
const showError = (text) => { document.getElementById("error").textContent = text; };
async function post(path, body) {
  const res = await fetch("/api/auth" + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(oauthQuery ? { ...body, oauth_query: oauthQuery } : body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return showError(data.message || data.error_description || "Something went wrong. Try again.");
  if (data.url) return location.assign(data.url); // back to Claude / ChatGPT, or on to /consent
  showError("Signed in. You can close this page and connect from Claude or ChatGPT.");
}
const field = (form, name) => form.elements.namedItem(name).value;
const signIn = document.getElementById("sign-in");
if (signIn) signIn.addEventListener("submit", (e) => { e.preventDefault();
  post("/sign-in/email", { email: field(signIn, "email"), password: field(signIn, "password") }); });
const signUp = document.getElementById("sign-up");
if (signUp) signUp.addEventListener("submit", (e) => { e.preventDefault();
  post("/sign-up/email", { name: field(signUp, "name"), email: field(signUp, "email"), password: field(signUp, "password") }); });
const params = new URLSearchParams(location.search);
const client = document.getElementById("client");
if (client) {
  client.textContent = params.get("client_id") || "this app";
  document.getElementById("scopes").textContent = params.get("scope") || "(none)";
  document.getElementById("allow").addEventListener("click", () => post("/oauth2/consent", { accept: true }));
  document.getElementById("deny").addEventListener("click", () => post("/oauth2/consent", { accept: false }));
}
`;

/** Serves /login, /consent and their script; returns null for any other path. */
export function servePage(request: Request): Response | null {
  if (request.method !== "GET") return null;
  const { pathname } = new URL(request.url);
  const html = (body: string) => new Response(body, { headers: { "Content-Type": "text/html; charset=utf-8", ...SECURITY_HEADERS } });
  if (pathname === "/login") return html(LOGIN_HTML);
  if (pathname === "/consent") return html(CONSENT_HTML);
  if (pathname === "/auth-pages.js") {
    return new Response(SCRIPT, { headers: { "Content-Type": "text/javascript; charset=utf-8", ...SECURITY_HEADERS } });
  }
  return null;
}
