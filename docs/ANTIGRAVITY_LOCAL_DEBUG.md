# Antigravity IDE Local Debugging

The repository includes VS Code-compatible tasks and launch profiles for
Antigravity IDE. They keep the API and SPA on the host for reliable TypeScript
breakpoints while MongoDB and the local LLM mock run in Docker.

## Prerequisites

- Antigravity IDE
- Docker Desktop with Compose v2
- Node.js `>=24.15 <25`

On macOS, install the supported Node line without replacing another globally
linked Node version:

```bash
brew install node@24
```

The project launchers resolve `/opt/homebrew/opt/node@24/bin/node`, Intel
Homebrew, NVM, or `DAILY_EV_NODE24_BIN`. Antigravity integrated terminals put
`scripts/ide/bin` first in `PATH`, so `node` and `npm` use the same supported
runtime as the debugger.

## Open The Project

Open `daily-ev-news-agent.code-workspace` in Antigravity IDE. Then run
`Dependencies: Install` once from **Terminal > Run Task**. It uses `npm ci` and
separate ignored caches for the API and UI, preventing global-cache ownership or
concurrency problems.

No secret is stored in the workspace, task, or launch configuration. The API
loads ignored local configuration through its existing runtime policy. Do not
add credentials to `.vscode`, the workspace file, source code, or committed
environment files.

## Debug Profiles

- `API: Debug` starts MongoDB and the local LLM mock, ensures MongoDB indexes,
  then launches `nodejs/src/server.ts` under the JavaScript debugger. The
  transactional outbox remains enabled, but its Kafka dispatcher is paused so
  broker availability cannot add noise to ordinary API debugging.
- `API: Debug with Kafka` also starts the local Kafka-compatible broker and
  leaves the configured outbox dispatcher enabled for eventing breakpoints.
- `UI: Debug in Chrome` starts Vite on `http://127.0.0.1:5173` and opens a browser
  debugger with source maps rooted at `ui/`.
- `Full Stack: Debug` runs both profiles and stops both when the session ends.
- `API Test: Current File` runs the currently open Vitest file with breakpoints.

Select a profile in **Run and Debug**, set a breakpoint, and press `F5`.

The API is available at `http://127.0.0.1:8000`; the decoupled SPA is available
at `http://127.0.0.1:5173`.

## Useful Tasks

- `Infrastructure: Start` starts only MongoDB, replica-set initialization, and
  the LLM mock. It deliberately does not start the Docker API, avoiding a port
  collision with the host debugger. The replica-set initializer runs separately
  from Compose health waiting because it is an intentionally one-shot service.
- `Infrastructure: Logs` follows infrastructure logs.
- `Infrastructure: Stop` stops the local infrastructure containers without
  deleting volumes.
- `Kafka: Start` and `Kafka: Stop` control the optional eventing dependency.
- `API: Build`, `API: Test`, and `UI: Build` use the same Node 24 resolver as the
  debugger.

If Node is installed in a custom location, configure it only in the shell that
launches Antigravity:

```bash
export DAILY_EV_NODE24_BIN=/absolute/path/to/node
```

Do not place credentials in this variable or in IDE settings.
