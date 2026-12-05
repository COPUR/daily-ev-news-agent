#!/bin/sh
# Generate local-only app.env + operator.credentials (random secrets, never committed).
set -eu
cd "$(dirname "$0")"
[ -f app.env ] && { echo "app.env exists; delete it to regenerate"; exit 0; }
PW=$(openssl rand -hex 16); JWT=$(openssl rand -hex 32); MK=$(openssl rand -hex 32)
grep -vE '^(APP_HOST|APP_PORT|CORS_ALLOWED_ORIGINS_CSV|MONGODB_URI|INTERNAL_AUTH_USERNAME|INTERNAL_AUTH_PASSWORD|INTERNAL_AUTH_JWT_SECRET|RUNTIME_SECRETS_MASTER_KEY|INTERNAL_AUTH_PASSKEY_ALLOWED_ORIGINS_CSV|NODE_ENV|LOG_LEVEL)=' ../../nodejs/.env.example > app.env
cat >> app.env <<EOV
NODE_ENV=development
LOG_LEVEL=info
APP_HOST=0.0.0.0
APP_PORT=8000
CORS_ALLOWED_ORIGINS_CSV=http://localhost:8000,http://127.0.0.1:8000
INTERNAL_AUTH_PASSKEY_ALLOWED_ORIGINS_CSV=http://localhost:8000
INTERNAL_AUTH_USERNAME=operator
INTERNAL_AUTH_PASSWORD=$PW
INTERNAL_AUTH_JWT_SECRET=$JWT
RUNTIME_SECRETS_MASTER_KEY=$MK
EOV
printf 'DEN_OPERATOR_USER=operator\nDEN_OPERATOR_PASSWORD=%s\n' "$PW" > operator.credentials
chmod 600 app.env operator.credentials
echo "wrote app.env and operator.credentials (local only)"
