import type { ConsentDescription } from "@cloudflare/workers-oauth-provider";
import { escapeHtml as esc } from "../oauth-ui";
import { focusPage, icon, requester } from "../ui/shell";
import { AUTHORIZE_PATH, DISCOVERY_SCOPE, RESOURCE } from "./config";

interface ConsentPage {
  details: ConsentDescription;
  accountId: string;
  controllerId: string;
  handle: string;
  proof: string;
}

export function consentPage(
  page: ConsentPage,
  headers: Headers,
  callbackOrigin: string,
): Response {
  const { details, accountId, controllerId, handle, proof } = page;
  headers.set("Content-Type", "text/html; charset=utf-8");
  // Chromium also applies form-action to the POST redirect. Permit only the already
  // verified callback origin alongside this origin, not a scheme or wildcard.
  headers.set(
    "Content-Security-Policy",
    `default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' ${callbackOrigin}`,
  );
  headers.set("Cache-Control", "no-store, no-transform");
  headers.set("Pragma", "no-cache");
  // No referrer to the client; unlike no-referrer, this keeps the Origin on a same-origin POST.
  headers.set("Referrer-Policy", "same-origin");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  return new Response(
    focusPage({
      title: "Connect to Vocs Code · Staging",
      plainBrand: true,
      wide: true,
      card: `${requester("Authorization request", "Vocs Code staging · discovery only", "C")}
<div class="mcp-focus-title"><h1>Connect ${esc(details.clientName)} to Vocs Code</h1><p class="v-text">Check the registered client and its callback before you decide.</p></div>
<dl class="mcp-facts">
<div><dt>Client ID</dt><dd><code class="v-mono">${esc(details.clientId)}</code></dd></div>
<div><dt>Registered callback</dt><dd><span>Destination: <span class="v-mono">${esc(details.redirectHost)}</span></span><code class="v-mono mcp-uri">${esc(details.redirectUri)}</code></dd></div>
<div><dt>Resource</dt><dd><code class="v-mono mcp-uri">${esc(RESOURCE)}</code></dd></div>
<div><dt>Account ID</dt><dd><code class="v-mono mcp-uri" data-account-id="${esc(accountId)}">${esc(accountId)}</code></dd></div>
<div><dt>Controller ID</dt><dd><code class="v-mono mcp-uri" data-controller-id="${esc(controllerId)}">${esc(controllerId)}</code></dd></div>
</dl>
${details.redirectIsLoopback ? `<div class="v-note v-note-danger">${icon.alert()}<span>Another local process could be listening at this callback. Proceed only if you just started connecting from the app.</span></div>` : ""}
<form class="mcp-consent" method="post" action="${AUTHORIZE_PATH}">
<input type="hidden" name="client_id" value="${esc(details.clientId)}">
<input type="hidden" name="handle" value="${esc(handle)}">
<input type="hidden" name="proof" value="${esc(proof)}">
<fieldset class="mcp-scopes"><legend class="v-label">Permission</legend><p class="mcp-scope"><code class="v-mono">${DISCOVERY_SCOPE}</code><span class="mcp-scope-desc">List permitted computers, workspaces and sessions. Cannot read transcripts, create sessions, send prompts or interrupt work.</span></p></fieldset>
<div class="v-note">${icon.lock()}<span><strong>Separate desktop grant required.</strong> This consent alone gives no desktop access. Copy the Account ID and Controller ID above into a separate grant on each desktop you choose.</span></div>
<div class="v-note v-note-danger">${icon.alert()}<span><strong>Session titles may contain prompt text.</strong> Discovery requests and results are readable by the cloud gateway and relay while they pass through. The cloud does not log or retain these payloads.</span></div>
<div class="mcp-decide"><button class="v-btn v-btn-primary v-btn-lg" name="decision" value="approve">Allow discovery</button><button class="v-btn v-btn-secondary v-btn-lg" name="decision" value="deny">Deny</button></div>
</form>`,
      foot: "<span>Signed in with Vocs Login</span><span>Staging · Private by invitation</span>",
    }),
    { headers },
  );
}
