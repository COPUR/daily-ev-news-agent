#!/bin/bash
# Generate local-only app.env + operator.credentials (random secrets, never committed).
set -eu
cd "$(dirname "$0")"
[ -f app.env ] && { echo "app.env exists; delete it to regenerate"; exit 0; }
HOST_PORT="${HOST_PORT:-8000}"
APP_PORT="${APP_PORT:-8000}"
DEFAULT_PUBLIC_URL="http://localhost:${HOST_PORT}" # 12f-allow: local deliverable env generator fallback
LOOPBACK_IP_ORIGIN="http://127.0.0.1:${HOST_PORT}" # 12f-allow: local deliverable loopback CORS origin
PUBLIC_BASE_URL="${PUBLIC_BASE_URL:-${DEFAULT_PUBLIC_URL}}"
PW=$(openssl rand -hex 16); TEST_PW=$(openssl rand -hex 16); OWNER_PW=$(openssl rand -hex 16); JWT=$(openssl rand -hex 32); MK=$(openssl rand -hex 32)
grep -vE '^(APP_HOST|APP_PORT|HOST_PORT|PUBLIC_BASE_URL|AUTH_MODE|PUBLISHER_MODE|PUBLISHER_LIVE_ENABLED|PIPELINE_OPERATION_MAX_SOURCES|CORS_ALLOWED_ORIGINS_CSV|MONGODB_URI|INTERNAL_AUTH_USERNAME|INTERNAL_AUTH_PASSWORD|INTERNAL_AUTH_TEST_USERNAME|INTERNAL_AUTH_TEST_PASSWORD|INTERNAL_AUTH_TEST_OWNER_USERNAME|INTERNAL_AUTH_TEST_OWNER_PASSWORD|INTERNAL_AUTH_JWT_SECRET|RUNTIME_SECRETS_MASTER_KEY|INTERNAL_AUTH_PASSKEY_ALLOWED_ORIGINS_CSV|INTERNAL_AUTH_PASSKEY_BOOTSTRAP_ENABLED|OAUTH2_PUBLIC_ORIGIN|TWITTER_OAUTH2_REDIRECT_URI|NODE_ENV|LOG_LEVEL)=' ../../nodejs/.env.example > app.env
cat >> app.env <<EOV
NODE_ENV=development
LOG_LEVEL=info
APP_HOST=0.0.0.0
APP_PORT=${APP_PORT}
HOST_PORT=${HOST_PORT}
PUBLIC_BASE_URL=${PUBLIC_BASE_URL}
AUTH_MODE=local-issuer
PUBLISHER_MODE=dry-run
PUBLISHER_LIVE_ENABLED=false
PIPELINE_OPERATION_MAX_SOURCES=50
CORS_ALLOWED_ORIGINS_CSV=${PUBLIC_BASE_URL},${LOOPBACK_IP_ORIGIN}
INTERNAL_AUTH_PASSKEY_ALLOWED_ORIGINS_CSV=${PUBLIC_BASE_URL}
INTERNAL_AUTH_PASSKEY_BOOTSTRAP_ENABLED=true
OAUTH2_PUBLIC_ORIGIN=${PUBLIC_BASE_URL}
TWITTER_OAUTH2_REDIRECT_URI=${LOOPBACK_IP_ORIGIN}/oauth/x/callback
INTERNAL_AUTH_USERNAME=operator
INTERNAL_AUTH_PASSWORD=$PW
INTERNAL_AUTH_TEST_USERNAME=den-test-operator
INTERNAL_AUTH_TEST_PASSWORD=$TEST_PW
INTERNAL_AUTH_TEST_OWNER_USERNAME=den-test-owner
INTERNAL_AUTH_TEST_OWNER_PASSWORD=$OWNER_PW
INTERNAL_AUTH_JWT_SECRET=$JWT
RUNTIME_SECRETS_MASTER_KEY=$MK
EOV
# Native MongoDB (ADR-0030): URI with the DEN user's password from the macOS keychain. Never printed, never committed.
if command -v security >/dev/null 2>&1 && DEN_MONGO_PW=$(security find-generic-password -s den-mongo-den -w 2>/dev/null); then
  ENC=$(DEN_MONGO_PW="$DEN_MONGO_PW" python3 -c 'import os,urllib.parse;print(urllib.parse.quote(os.environ["DEN_MONGO_PW"],safe=""))')
  # All DEN_MONGO_* settings (defaults + validation) come from the single loader (ADR-0030).
  DEN_MONGO_PROFILE=container; source ../native-mongo/init-env.sh   # cwd is this script's dir (cd above)
  printf 'MONGODB_URI=%s\n' "mongodb://${DEN_MONGO_USER}:${ENC}@${DEN_MONGO_HOST}:${DEN_MONGO_PORT}/daily_ev_news_agent?authSource=daily_ev_news_agent&replicaSet=rs0&directConnection=true&tls=true&tlsCAFile=/run/certs/mongo-ca.pem&retryWrites=true&w=majority" >> app.env
else
  echo "WARN: no den-mongo-den keychain item; run deploy/native-mongo/setup.sh first or use --profile rollback-mongo" >&2
fi
printf 'DEN_OPERATOR_USER=operator\nDEN_OPERATOR_PASSWORD=%s\nDEN_TEST_OPERATOR_USER=den-test-operator\nDEN_TEST_OPERATOR_PASSWORD=%s\nDEN_TEST_OWNER_USER=den-test-owner\nDEN_TEST_OWNER_PASSWORD=%s\n' "$PW" "$TEST_PW" "$OWNER_PW" > operator.credentials
chmod 600 app.env operator.credentials
echo "wrote app.env and operator.credentials (local only)"
