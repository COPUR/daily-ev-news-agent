import "./styles.css";
import { loadUiAuthConfig } from "./auth/config";
import { OAuthClient } from "./auth/oauthClient";
import { ApiTokenManager } from "./auth/tokenManager";

const config = loadUiAuthConfig();
const oauthClient = new OAuthClient(config);
const tokenManager = new ApiTokenManager(oauthClient);

function tokenSummary() {
  const token = tokenManager.tokenState;
  if (!token) return "No active token session.";
  const remainingSeconds = Math.max(0, Math.floor((token.expiresAtEpochMs - Date.now()) / 1000));
  return `client token type=${token.tokenType || "DPoP"}, expires in ${remainingSeconds}s, scope=${token.scope || "-"}`;
}

function render(message = "") {
  const token = tokenManager.tokenState;
  const tokenActive = Boolean(token?.accessToken);
  const app = document.getElementById("app");
  if (!app) return;
  app.innerHTML = `
    <main>
      <h1>Daily EV News SPA</h1>
      <p>Decoupled UI service with Keycloak Authorization Code + PKCE + DPoP, and API token lifecycle manager.</p>

      <section class="panel">
        <div class="row">
          <button id="loginBtn" type="button">Login</button>
          <button id="registerBtn" type="button" class="secondary">Register</button>
          <button id="logoutBtn" type="button" class="secondary" ${tokenActive ? "" : "disabled"}>Logout</button>
        </div>
        <p class="small">Legacy dashboard is disabled in decoupled SPA mode.</p>
        <p class="small ${tokenActive ? "status-ok" : "status-warn"}">${tokenSummary()}</p>
      </section>

      <section class="panel">
        <div class="row">
          <button id="healthBtn" type="button" class="secondary">GET /health (public)</button>
          <button id="articlesBtn" type="button" ${tokenActive ? "" : "disabled"}>GET /articles/page (DPoP)</button>
        </div>
      </section>

      ${message ? `<section class="panel"><pre>${message}</pre></section>` : ""}
    </main>
  `;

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
      const response = await tokenManager.authorizeApiFetch(
        `${config.apiBaseUrl}/api/articles/page?limit=5&offset=0&includeAllDates=true&sortBy=publishedAt&sortDir=desc`,
      );
      const payload = await response.json();
      render(JSON.stringify(payload, null, 2));
    } catch (error) {
      render(`protected api error: ${String(error)}`);
    }
  });
}

async function bootstrap() {
  try {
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

    const callbackHandled = await tokenManager.consumeAuthorizationCallback(searchParams);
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
