# Native macOS MongoDB for DEN

See [ADR-0030](../../docs/adr/ADR-0030-native-macos-mongodb-for-den.md) and the runbook section in `docs/RUNBOOK.md`.

- `setup.sh`: install, configure (`mongod.conf.template`), TLS, auth, replica set. Idempotent. Secrets go to the macOS keychain only.
- `migrate.sh <container>`: dump from the containerized DEN Mongo, restore natively, compare counts.

## Configuration (twelve-factor)
The scripts read their connection settings from the environment. The defaults are for the developer Mac only (ADR-0030):

| Variable | Dev default | Used by |
|---|---|---|
| `DEN_MONGO_HOST` | loopback (`setup.sh`, `migrate.sh`); `host.docker.internal` (`make-env.sh`, from containers) | all |
| `DEN_MONGO_PORT` | `27017` | all |
| `DEN_MONGO_USER` | `den_app` | all |
| `DEN_MONGO_BIND_IP` | same as `DEN_MONGO_HOST` | `setup.sh` (rendered into `mongod.conf`) |
| `DEN_MONGO_HOME` | `~/.den-mongo` | TLS material and keyfile, outside git |

Passwords live only in the macOS keychain (`den-mongo-admin`, `den-mongo-den`), and the scripts never print them.

