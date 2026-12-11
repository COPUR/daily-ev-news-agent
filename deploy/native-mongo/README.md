# Native macOS MongoDB for DEN

See [ADR-0030](../../docs/adr/ADR-0030-native-macos-mongodb-for-den.md) and the runbook section in `docs/RUNBOOK.md`.

- `setup.sh`: install, configure (`mongod.conf.template`), TLS, auth, replica set. Idempotent. Secrets go to the macOS keychain only.
- `migrate.sh <container>`: dump from the containerized DEN Mongo, restore natively, compare counts.

- `init-env.sh`: the **single configuration loader**. `setup.sh`, `migrate.sh` and `deploy/local-deliverable/make-env.sh` source it, and none of them carries its own defaults. It sets defaults, validates every value and fails fast on a missing or invalid one. It never defines secrets.

## Configuration (twelve-factor)
All settings come from the environment through `init-env.sh`. The defaults are for the developer Mac only (ADR-0030):

| Variable | Dev default | Used by |
|---|---|---|
| `DEN_MONGO_PROFILE` | **required**: `host` (scripts on the Mac) or `container` (apps in Docker). Each script sets it before sourcing. | all |
| `DEN_MONGO_HOST` | loopback (`setup.sh`, `migrate.sh`); `host.docker.internal` (`make-env.sh`, from containers) | all |
| `DEN_MONGO_PORT` | `27017` | all |
| `DEN_MONGO_USER` | `den_app` | all |
| `DEN_MONGO_BIND_IP` | same as `DEN_MONGO_HOST` | `setup.sh` (rendered into `mongod.conf`) |
| `DEN_MONGO_HOME` | `~/.den-mongo` | TLS material and keyfile, outside git |
| `DEN_MONGO_CA` | `$DEN_MONGO_HOME/ca/ca.pem` | public CA cert mounted read-only into containers |

Passwords live only in the macOS keychain (`den-mongo-admin`, `den-mongo-den`), and the scripts never print them.

