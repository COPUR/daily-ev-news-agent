# ADR-0030: Native macOS MongoDB for DEN

- Status: Accepted (approved by Ali Çopur, 2026-12-09)
- Date: 2026-12-07
- Deciders: Ali Copur (owner); Engineering Lead agent
- Supersedes (for the local Mac deliverable only): the containerized `mongodb` service in `deploy/local-deliverable/compose.yml`. ADR-0010 (MongoDB-native persistence, replica-set/transaction requirement) is unchanged.

## Context and problem statement

DEN runs on a 32 GB Mac under Docker Desktop. On Apple's Virtualization framework (VZ) the Docker VM keeps memory once Linux has used it (including page cache), and Resource Saver never triggers while essential containers run. MongoDB inside the VM is the largest, most cache-hungry resident workload, so its pages stay reserved in the VM for as long as Docker runs. The VM also cannot return them without a Docker restart.

## Decision drivers

- Lower, more predictable Docker VM memory; Mongo data must survive Docker restarts, VM switches (VZ to Docker VMM, which uses a separate disk), and volume loss.
- DEN requires a replica set (multi-document transactions + outbox, ADR-0010), so a single-node `rs0` is mandatory.
- No new paid services; secrets never in git; no 0.0.0.0 exposure.

## Considered options

1. Keep Mongo in Docker, cap with `mem_limit` and WiredTiger cache (status quo; VM RSS still ratchets up).
2. Move Mongo to native macOS (`brew services`), DEN stays in Docker. **Chosen.**
3. Switch Docker to Docker VMM only (reclaims memory but needs a new disk, no Rosetta, known MongoDB/VirtioFS issues).

## Decision outcome

MongoDB Community 8.0.x (same major as the previous `mongo:8.0.38` image) runs natively via `brew services` (`sh.brew.mongodb-community@8.0`), single-node replica set `rs0`, data in `/opt/homebrew/var/mongodb` on the internal SSD, WiredTiger cache 2 GB. DEN containers connect through `host.docker.internal:27017` (host loopback on Docker Desktop, verified on VZ).

Security layer between DEN and Mongo:

| Control | Setting |
| --- | --- |
| Network | `bindIp: 127.0.0.1` only. Nothing listens on a LAN address (verified: connection to the LAN IP is refused). |
| Transport | `tls.mode: requireTLS`, local CA (3072-bit RSA, 5 y) and server cert with SAN `localhost`, `host.docker.internal`, `127.0.0.1`, `::1`. CA cert is mounted read-only into the app container. |
| AuthN/Z | `authorization: enabled` + `keyFile` (replica set). `denadmin` (root, admin only) and `den_app` (`readWrite` on `daily_ev_news_agent` plus `clusterMonitor`, which the reliability collectors need for `serverStatus` and `replSetGetStatus`). |
| Secrets | Passwords and keyfile only in the macOS keychain (`den-mongo-admin`, `den-mongo-den`, `den-mongo-keyfile`) and `~/.den-mongo` (700/600, outside git). The app URI is written to the git-ignored `app.env` by `make-env.sh`. No secret is in this repo or in `mongod.conf`. |

URI note: the app uses `directConnection=true` with `replicaSet=rs0`. The replica-set member is registered as `127.0.0.1:27017`, which is not reachable from a container, so topology discovery must be disabled. The previous containerized setup used the same flags.

### Consequences

- Good: Docker VM no longer holds Mongo's working set; Mongo survives Docker restarts and the VZ to Docker VMM switch (the VMM disk does not need a Mongo volume migration).
- Good: authenticated, TLS-only, loopback-only DB, which the container before had not enforced.
- Bad: Mongo is now a host service (launchd via brew). If the Mac sleeps or reboots it must be running before DEN starts (`planned_reboot` classifies `mongod` as essential).
- Bad: `host.docker.internal` is a Docker Desktop feature; CI on Linux runners keeps the containerized Mongo (HA drill compose files are unchanged).

### Rollback

1. `docker compose -p deliverable-den -f compose.yml --profile rollback-mongo up -d mongodb mongodb-init` (old `deliverable-den_mongodb-data` volume is kept untouched).
2. Replace `MONGODB_URI` in `app.env` with `mongodb://mongodb:27017/daily_ev_news_agent?replicaSet=rs0&directConnection=true` (the backup `app.env.bak-native-mongo` has the old file).
3. Data written after cut-over: `mongodump` from native and `mongorestore --drop` into the container, or accept loss.
4. Optional: `brew services stop mongodb-community@8.0`.

### Confirmation

`deploy/native-mongo/migrate.sh` verifies per-collection document and index counts. Negative checks: no-auth query denied, no-TLS connection closed, TLS without the CA rejected.
