import "./styles.css";
import { loadUiAuthConfig } from "./auth/config";
import { OAuthClient } from "./auth/oauthClient";
import { ApiTokenManager } from "./auth/tokenManager";

const config = loadUiAuthConfig();
const oauthClient = config.authDisabled ? null : new OAuthClient(config);
const tokenManager = oauthClient ? new ApiTokenManager(oauthClient) : null;

function tokenSummary() {
  if (config.authDisabled) return "Auth disabled (local development mode).";
  const token = tokenManager.tokenState;
  if (!token) return "No active token session.";
  const remainingSeconds = Math.max(0, Math.floor((token.expiresAtEpochMs - Date.now()) / 1000));
  return `client token type=${token.tokenType || "DPoP"}, expires in ${remainingSeconds}s, scope=${token.scope || "-"}`;
}

function render(message = "") {
  const token = tokenManager?.tokenState || null;
  const tokenActive = Boolean(token?.accessToken);
  const canCallProtectedApi = config.authDisabled || tokenActive;
  const app = document.getElementById("app");
  if (!app) return;
  app.innerHTML = `
    <main>
      <h1>Daily EV News SPA</h1>
      <p>${config.authDisabled
        ? "Decoupled UI service in no-auth mode."
        : "Decoupled UI service with Keycloak Authorization Code + PKCE + DPoP, and API token lifecycle manager."}</p>

      <section class="panel">
        ${config.authDisabled
          ? `<p class="small status-ok">Security is disabled for local development.</p>`
          : `<div class="row">
              <button id="loginBtn" type="button">Login</button>
              <button id="registerBtn" type="button" class="secondary">Register</button>
              <button id="logoutBtn" type="button" class="secondary" ${tokenActive ? "" : "disabled"}>Logout</button>
            </div>`}
        <p class="small">${config.authDisabled ? "Legacy dashboard and API are open in this mode." : "Legacy dashboard is disabled in decoupled SPA mode."}</p>
        <p class="small ${tokenActive ? "status-ok" : "status-warn"}">${tokenSummary()}</p>
      </section>

      <section class="panel">
        <div class="row">
          <button id="healthBtn" type="button" class="secondary">GET /health (public)</button>
          <button id="articlesBtn" type="button" ${canCallProtectedApi ? "" : "disabled"}>GET /articles/page (${config.authDisabled ? "no auth" : "DPoP"})</button>
        </div>
      </section>

      ${message ? `<section class="panel"><pre>${message}</pre></section>` : ""}
    </main>
  `;

  if (!config.authDisabled && oauthClient && tokenManager) {
    document.getElementById("loginBtn")?.addEventListener("click", async () => {
      await oauthClient.redirectToAuthorize("login");
    });

    document.getElementById("registerBtn")?.addEventListener("click", async () => {
      await oauthClient.redirectToAuthorize("register");
    });

    document.getElementById("logoutBtn")?.addEventListener("click", async () => {
      const current = tokenManager.tokenState;
      const logoutUrl = await oauthClient.buildLogoutUrl(current?.idToken || "");
      tokenManager.clear();
      window.location.assign(logoutUrl);
    });
  }

  document.getElementById("healthBtn")?.addEventListener("click", async () => {
    try {
      const response = await fetch(`${config.apiBaseUrl}/health`);
      const payload = await response.json();
      render(JSON.stringify(payload, null, 2));
    } catch (error) {
      render(`health error: ${String(error)}`);
    }
  });

  document.getElementById("articlesBtn")?.addEventListener("click", async () => {
    try {
      const endpoint = `${config.apiBaseUrl}/api/articles/page?limit=5&offset=0&includeAllDates=true&sortBy=publishedAt&sortDir=desc`;
      const response = config.authDisabled
        ? await fetch(endpoint)
        : await tokenManager!.authorizeApiFetch(endpoint);
      const payload = await response.json();
      render(JSON.stringify(payload, null, 2));
    } catch (error) {
      render(`protected api error: ${String(error)}`);
    }
  });
}

async function bootstrap() {
  try {
    if (config.authDisabled) {
      render();
      return;
    }

    const searchParams = new URLSearchParams(window.location.search);
    const oidcError = searchParams.get("error");
    if (oidcError) {
      const detail = searchParams.get("error_description") || oidcError;
      // Clear stale callback params/transaction to avoid repeated bootstrap failures on refresh.
      sessionStorage.removeItem("daily_ev_ui.oauth_tx.v1");
      window.history.replaceState({}, "", window.location.pathname);
      render(`bootstrap error: OIDC error: ${detail}\n\nStale callback state was cleared. Click Login again.`);
      return;
    }

    const callbackHandled = await tokenManager!.consumeAuthorizationCallback(searchParams);
    if (callbackHandled) {
      window.history.replaceState({}, "", window.location.pathname);
    }

    render();
    window.setInterval(() => {
      render();
    }, 10000);
  } catch (error) {
    render(`bootstrap error: ${String(error)}`);
  }
}

void bootstrap();
