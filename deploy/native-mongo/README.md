# Native macOS MongoDB for DEN

See [ADR-0030](../../docs/adr/ADR-0030-native-macos-mongodb-for-den.md) and the runbook section in `docs/RUNBOOK.md`.

- `setup.sh`: install, configure (`mongod.conf.template`), TLS, auth, replica set. Idempotent. Secrets go to the macOS keychain only.
- `migrate.sh <container>`: dump from the containerized DEN Mongo, restore natively, compare counts.
