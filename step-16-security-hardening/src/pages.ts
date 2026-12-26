// ---------------------------------------------------------------------------
// The pages a person sees while Claude or ChatGPT connects:
//   /login          sign in, or create an account (which also creates their company)
//   /select-company pick the company this connection is for (only shown to
//                   people in more than one company; step 7)
//   /consent        allow or deny this app access to their sales data
// and one they open from an admin's invitation link (step 7):
//   /invite         sign in with the invited email and accept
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
<p>It will be able to read <b>this company's</b> sales data and add orders, and, if you are an admin of it, manage its settings and members.</p>
<p><small>Requested scopes: <span id="scopes"></span></small></p>
<button id="allow">Allow</button> <button id="deny">Deny</button>`,
);

// Runs in the browser. Plain JS, no build step. Text from the server (company
// names, emails) is shown with textContent, never as HTML.
const SCRIPT = `
const params = new URLSearchParams(location.search);
// Only the OAuth pages carry Better Auth's SIGNED query (it has "sig"). The
// /invite page's ?id= is not one, and must not be sent as oauth_query.
const oauthQuery = params.has("sig") ? location.search.slice(1) : "";
const showError = (text) => { document.getElementById("error").textContent = text; };
// One call to Better Auth. Returns the JSON, or null after showing the error.
async function call(path, body) {
  const res = await fetch("/api/auth" + path, body === undefined
    ? { headers: { Accept: "application/json" } }
    : { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(oauthQuery ? { ...body, oauth_query: oauthQuery } : body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { showError(data.message || data.error_description || "Something went wrong. Try again."); return null; }
  return data ?? {};
}
// A step of the OAuth flow: follow the url Better Auth sends back.
async function post(path, body) {
  const data = await call(path, body);
  if (!data) return;
  if (data.url) return location.assign(data.url); // back to Claude / ChatGPT, or on to the next page
  if (onSignedIn) return onSignedIn();
  showError("Signed in. You can close this page and connect from Claude or ChatGPT.");
}
let onSignedIn = null;
const field = (form, name) => form.elements.namedItem(name).value;
const signIn = document.getElementById("sign-in");
if (signIn) signIn.addEventListener("submit", (e) => { e.preventDefault();
  post("/sign-in/email", { email: field(signIn, "email"), password: field(signIn, "password") }); });
const signUp = document.getElementById("sign-up");
if (signUp) signUp.addEventListener("submit", (e) => { e.preventDefault();
  post("/sign-up/email", { name: field(signUp, "name"), email: field(signUp, "email"), password: field(signUp, "password") }); });

// /consent
const client = document.getElementById("client");
if (client) {
  client.textContent = params.get("client_id") || "this app";
  document.getElementById("scopes").textContent = params.get("scope") || "(none)";
  document.getElementById("allow").addEventListener("click", () => post("/oauth2/consent", { accept: true }));
  document.getElementById("deny").addEventListener("click", () => post("/oauth2/consent", { accept: false }));
}

// /select-company: set the session's company (Better Auth checks membership),
// then continue the OAuth flow, which checks it again before issuing a token.
const companies = document.getElementById("companies");
if (companies) (async () => {
  const list = await call("/organization/list");
  if (!list) return;
  companies.textContent = "";
  for (const company of list) {
    const button = document.createElement("button");
    button.textContent = company.name;
    button.style.display = "block";
    button.style.margin = ".4rem 0";
    button.addEventListener("click", async () => {
      if (!(await call("/organization/set-active", { organizationId: company.id }))) return;
      post("/oauth2/continue", { postLogin: true });
    });
    companies.appendChild(button);
  }
})();

// /invite: show the invitation to its recipient, who signs in and accepts.
const inviteDetails = document.getElementById("invite-details");
if (inviteDetails) {
  const invitationId = params.get("id") || "";
  const show = (id, visible) => { document.getElementById(id).hidden = !visible; };
  async function loadInvite() {
    showError("");
    const res = await fetch("/api/auth/organization/get-invitation?id=" + encodeURIComponent(invitationId), { headers: { Accept: "application/json" } });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      inviteDetails.textContent = "Sign in to see your invitation.";
      show("invite-auth", true); show("accept", false); show("sign-out", false);
      return;
    }
    show("invite-auth", false);
    if (!res.ok) {
      inviteDetails.textContent = data.message || "This invitation can't be used: it may have expired, been used, or be for another email address.";
      show("accept", false); show("sign-out", true);
      return;
    }
    inviteDetails.textContent = "You are invited to join " + data.organizationName + " as " + data.role + ".";
    show("accept", true); show("sign-out", true);
  }
  onSignedIn = loadInvite;
  document.getElementById("accept").addEventListener("click", async () => {
    if (!(await call("/organization/accept-invitation", { invitationId }))) return;
    inviteDetails.textContent = "Done: you are now a member. Connect Claude or ChatGPT (or disconnect and connect again), and pick this company when asked.";
    show("accept", false);
  });
  document.getElementById("sign-out").addEventListener("click", async () => {
    await call("/sign-out", {});
    loadInvite();
  });
  loadInvite();
}
`;

const SELECT_COMPANY_HTML = page(
  "Choose a company",
  `<h1>Which company is this connection for?</h1>
<p>You belong to more than one company. The app will work in the one you pick, and only that one. To work in another company later, disconnect the app and connect it again.</p>
<div id="companies"><small>Loading your companies…</small></div>`,
);

const INVITE_HTML = page(
  "Accept invitation",
  `<h1>Join a company on Stockroom sales</h1>
<div id="invite-details"><small>Checking the invitation…</small></div>
<button id="accept" hidden>Accept invitation</button>
<div id="invite-auth" hidden>
<p>Sign in, or create an account, with <b>the email address the invitation was sent to</b>. Any other address is refused.</p>
<form id="sign-in"><input name="email" type="email" placeholder="Email" autocomplete="email" required>
<input name="password" type="password" placeholder="Password" autocomplete="current-password" required minlength="10">
<button>Sign in</button></form>
<form id="sign-up"><input name="name" placeholder="Your name" autocomplete="name" required maxlength="80">
<input name="email" type="email" placeholder="Email" autocomplete="email" required>
<input name="password" type="password" placeholder="Password (10+ characters)" autocomplete="new-password" required minlength="10">
<button>Create account</button></form></div>
<button id="sign-out" hidden>Sign out and use another email</button>`,
);

/** Serves the sign-in pages and their script; returns null for any other path. */
export function servePage(request: Request): Response | null {
  if (request.method !== "GET") return null;
  const { pathname } = new URL(request.url);
  const html = (body: string) => new Response(body, { headers: { "Content-Type": "text/html; charset=utf-8", ...SECURITY_HEADERS } });
  if (pathname === "/login") return html(LOGIN_HTML);
  if (pathname === "/consent") return html(CONSENT_HTML);
  if (pathname === "/select-company") return html(SELECT_COMPANY_HTML);
  if (pathname === "/invite") return html(INVITE_HTML);
  if (pathname === "/auth-pages.js") {
    return new Response(SCRIPT, { headers: { "Content-Type": "text/javascript; charset=utf-8", ...SECURITY_HEADERS } });
  }
  return null;
}
