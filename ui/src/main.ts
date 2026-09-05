import "./styles.css";
import { loadUiAuthConfig } from "./auth/config";
import { OAuthClient } from "./auth/oauthClient";
import { ApiTokenManager } from "./auth/tokenManager";

const config = loadUiAuthConfig();
// Remove credentials persisted by pre-hardening builds; current tokens and DPoP keys are memory-only.
sessionStorage.removeItem("daily_ev_ui.oauth_tokens.v1");
const oauthClient = config.authDisabled ? null : new OAuthClient(config);
const tokenManager = oauthClient ? new ApiTokenManager(oauthClient, config.apiBaseUrl) : null;

function tokenSummary() {
  if (config.authDisabled) return "Auth disabled (local development mode).";
  const token = tokenManager?.tokenState;
  if (!token) return "No active token session.";
  const remainingSeconds = Math.max(0, Math.floor((token.expiresAtEpochMs - Date.now()) / 1000));
  return `client token type=${token.tokenType || "DPoP"}, expires in ${remainingSeconds}s, scope=${token.scope || "-"}`;
}

function createElement<K extends keyof HTMLElementTagNameMap>(
  tagName: K,
  options: { className?: string; text?: string } = {},
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tagName);
  if (options.className) element.className = options.className;
  if (options.text !== undefined) element.textContent = options.text;
  return element;
}

function createButton(args: {
  id: string;
  text: string;
  className?: string;
  disabled?: boolean;
}): HTMLButtonElement {
  const button = createElement("button", { className: args.className, text: args.text });
  button.id = args.id;
  button.type = "button";
  button.disabled = Boolean(args.disabled);
  return button;
}

function render(message = "") {
  const token = tokenManager?.tokenState || null;
  const tokenActive = Boolean(token?.accessToken);
  const canCallProtectedApi = config.authDisabled || tokenActive;
  const app = document.getElementById("app");
  if (!app) return;

  const main = createElement("main");
  main.append(
    createElement("h1", { text: "Daily EV News SPA" }),
    createElement("p", {
      text: config.authDisabled
        ? "Decoupled UI service in no-auth mode."
        : "Decoupled UI service with Keycloak Authorization Code + PKCE + DPoP, and API token lifecycle manager.",
    }),
  );

  const authPanel = createElement("section", { className: "panel" });
  if (config.authDisabled) {
    authPanel.append(
      createElement("p", {
        className: "small status-ok",
        text: "Security is disabled for local development.",
      }),
    );
  } else {
    const authActions = createElement("div", { className: "row" });
    authActions.append(
      createButton({ id: "loginBtn", text: "Login" }),
      createButton({ id: "registerBtn", text: "Register", className: "secondary" }),
      createButton({ id: "logoutBtn", text: "Logout", className: "secondary", disabled: !tokenActive }),
    );
    authPanel.append(authActions);
  }
  authPanel.append(
    createElement("p", {
      className: "small",
      text: config.authDisabled
        ? "Legacy dashboard and API are open in this mode."
        : "Legacy dashboard is disabled in decoupled SPA mode.",
    }),
    createElement("p", {
      className: `small ${tokenActive ? "status-ok" : "status-warn"}`,
      text: tokenSummary(),
    }),
  );
  main.append(authPanel);

  const apiPanel = createElement("section", { className: "panel" });
  const apiActions = createElement("div", { className: "row" });
  apiActions.append(
    createButton({ id: "healthBtn", text: "GET /health (public)", className: "secondary" }),
    createButton({
      id: "articlesBtn",
      text: `GET /articles/page (${config.authDisabled ? "no auth" : "DPoP"})`,
      disabled: !canCallProtectedApi,
    }),
  );
  apiPanel.append(apiActions);
  main.append(apiPanel);

  if (message) {
    const messagePanel = createElement("section", { className: "panel" });
    messagePanel.append(createElement("pre", { text: message }));
    main.append(messagePanel);
  }

  app.replaceChildren(main);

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
      const matchedTransaction = oauthClient!.consumeRedirectError(searchParams);
      window.history.replaceState({}, "", window.location.pathname);
      render(matchedTransaction
        ? "bootstrap error: The identity provider declined the login request. Click Login to retry."
        : "bootstrap error: Ignored an invalid or unsolicited OAuth error callback.");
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
