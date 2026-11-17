# News Agent Installation

The dashboard starts on **Setup**. It creates drafts only. Newsletter authorization
and each X post remain explicit human decisions.

## Operator Wizards

The dashboard provides three guided, least-privilege workflows for operating a
new or existing news agent.

- **Install** stages source validation, editorial setup, optional X account
  configuration, and a preflight before a first pipeline run.
- **Debugger** is read-only: it gathers health, the latest pipeline evidence,
  and warning/error logs before directing the operator to remediation.
- **Administration** separates privileged scheduler and runtime configuration
  changes from daily editorial work. It requires internal authentication and
  an explicit confirmation before every mutation.

Scheduler routes use the same internal-auth policy as configuration and secret
management. Set `SYSTEM_SECRETS_REQUIRE_INTERNAL_AUTH=true` outside local
development and use a durable administrator identity provider in production.

## Prerequisites

1. Start the Node service with a writable local runtime configuration for local
   setup. Kubernetes deployments should set `RUNTIME_CONFIG_WRITABLE=false` and
   apply the same values through a ConfigMap and secret mechanism.
   Set `NODE_ENV=production` for production deployment. The verbose health
   endpoint treats a disabled event outbox dispatcher as a production failure.
2. Set `RUNTIME_SECRETS_MASTER_KEY` in the process environment before storing
   any credential through the dashboard. It is intentionally not accepted from
   the dashboard or an `.env` file. On macOS development hosts, `npm start` and
   `npm run dev:all` provision and read this value from the login Keychain item
   `daily-ev-news-agent.runtime-secrets-master-key`; production deployments do
   not use this fallback and must inject the value from their secret manager.
3. Configure internal administrator credentials and sign in through **Unlock
   secure settings**. The setup page never returns stored secrets.

## First Run

1. In **News sources**, choose **RSS feed** for a machine feed or **Website or
   newsletter page** for the conservative same-domain scraper. Enter a name,
   URL, and polling cadence.
2. Select **Validate source**. The preview runs the connector and editorial
   signal filter without creating a source. Correct warnings or errors, then
   select **Save source**. Repeat for every site or newsletter.
3. In **LLM and editorial profile**, select the provider, model, output
   language, character budget, and editorial persona. Enter an API key only
   for providers that require one, then save the profile.
4. In **Managed X account**, enter the OAuth2 Client ID and Client Secret, then
   select **Connect @ev_news_editorial with X** (or the handle configured via
   `EXPECTED_X_USERNAME`). The interactive PKCE callback validates
   `/2/users/me` and rejects every other account. Legacy bearer/OAuth 1.0a
   fields remain only for source-ingestion and compatibility paths.
5. In **Preflight and first run**, resolve required warnings and select **Run
   first pipeline**. The result becomes a newsletter draft in **Review**.
6. An editor reviews the draft, explicitly authorizes the chosen variant, then
   approves individual news items before selecting **Rewrite + Post to X**.

## Guardrails

- Source validation happens before the setup flow permits saving a source.
- Secrets are encrypted in the runtime-secret store and only configuration state
  is displayed.
- The selected language is persisted on the daily post and passed to the LLM.
- X is never posted by source setup, pipeline execution, or newsletter draft
  generation.
- **Advanced > X API v2** produces unsigned, copyable requests for supported
  v2 endpoints. Its manual composer link requires a person to review and submit
  the post; the application does not automate the X consumer web interface.
- The optional AI harness is default-off. It has no tools or publication access,
  records redacted evidence only, and pauses after repeated provider failures.

## Production Cutover

The local MongoDB profile is a single-node replica set for transaction-semantic
parity, not high availability. Before enabling multiple production workers, use a
three-member replica set or managed MongoDB, enable TLS/authentication, prove
backup restoration and primary failover, and configure workload identity for the
managed secret provider. See the MongoDB migration report for the full gate.
