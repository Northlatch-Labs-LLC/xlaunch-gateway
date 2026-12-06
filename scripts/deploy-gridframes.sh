#!/usr/bin/env bash
# GridFrames (slvdev / Tailscale 100.80.196.5) deployment pipeline for xlaunch-gateway.
#
# Usage:
#   ./scripts/deploy-gridframes.sh --check
#   ./scripts/deploy-gridframes.sh --deploy [--tag <sha>] [--skip-local-checks]
#   ./scripts/deploy-gridframes.sh --remote-swap <tag>
#   ./scripts/deploy-gridframes.sh --rollback <tag>
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SLVDEV_HOST="${SLVDEV_HOST:-slvdev}"
APP_UUID="${APP_UUID:-boeymudqqkbrpkuxixphjcwh}"
APP_DIR="/Users/gridframe/gridframes-server/vm-docker/extract/applications/applications/${APP_UUID}"
VOLUME_NAME="${APP_UUID}-gateway-data"
REGISTRY_IMAGE="localhost:5000/xlaunch/gateway"
PUBLIC_BASE_URL="${PUBLIC_BASE_URL:-https://gateway.xlaunch.work}"
DISABLE_ADMIN_SURFACE_VAL="${DISABLE_ADMIN_SURFACE:-false}"
DASHBOARD_ORIGINS_VAL="${DASHBOARD_ORIGINS:-https://xlaunch.work,https://www.xlaunch.work,https://gateway.xlaunch.work}"
XLAUNCH_PORTAL_URL_VAL="${XLAUNCH_PORTAL_URL:-https://gateway.xlaunch.work/portal}"
BILLING_STARTER_CREDIT_USD_VAL="${BILLING_STARTER_CREDIT_USD:-5}"

REMOTE_PATH_EXPORT='export PATH="/usr/local/bin:/opt/homebrew/bin:$HOME/.orbstack/bin:$PATH"'

usage() {
  cat <<'EOF'
Usage: deploy-gridframes.sh <mode> [options]

Modes:
  --check                      Read-only verification of slvdev (100.80.196.5), registry,
                               GridFrames DB, volume, and gateway endpoints (default)
  --deploy [--tag <tag>]       Build HEAD via SSH archive, push to localhost:5000, and swap
           [--skip-local-checks]
  --remote-swap <tag>          Snapshot volume, apply tag in compose + GridFrames DB, verify
  --rollback <tag>             Revert compose + GridFrames DB to an existing registry tag
EOF
}

remote() {
  ssh -o BatchMode=yes -o ConnectTimeout=10 "$SLVDEV_HOST" "$REMOTE_PATH_EXPORT; $1"
}

check_host() {
  echo "==> Probing $SLVDEV_HOST (Tailscale 100.80.196.5)..."
  remote "
    set -euo pipefail
    echo \"Host: \$(hostname) (\$(uname -m))\"
    reg_code=\$(curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:5000/v2/)
    echo \"Registry localhost:5000 -> HTTP \$reg_code\"
    [ \"\$reg_code\" = '200' ] || { echo 'ERROR: local registry offline'; exit 1; }

    echo 'GridFrames core containers:'
    docker ps --filter 'name=^/(xlaunch|xlaunch-db|xlaunch-redis|xlaunch-proxy|registry)$' --format '  {{.Names}}: {{.Image}} ({{.Status}})'

    echo 'GridFrames application record (${APP_UUID}):'
    docker exec xlaunch-db psql -U xlaunch -d xlaunch -tAc \"SELECT '  id=' || id || ' name=' || name || ' fqdn=' || fqdn || ' tag=' || COALESCE(docker_registry_image_tag, '<unset>') FROM applications WHERE uuid='${APP_UUID}';\"

    cid=\$(docker ps --filter \"name=${APP_UUID}\" -q | head -n 1)
    [ -n \"\$cid\" ] || { echo 'ERROR: running gateway container not found'; exit 1; }
    echo \"Running container: \$cid\"
    docker inspect \"\$cid\" --format '  Image={{.Config.Image}} Health={{.State.Health.Status}} Mounts={{range .Mounts}}{{.Name}}->{{.Destination}} {{end}}'

    echo 'SQLite row counts (redacted):'
    docker exec \"\$cid\" node -e '
      const fs = require(\"fs\"), path = require(\"path\"), Database = require(\"better-sqlite3\");
      const dbFile = fs.readdirSync(\"/app/server/data\").find(f => f.endsWith(\".db\"));
      if (!dbFile) throw new Error(\"No .db file in /app/server/data\");
      const db = new Database(path.join(\"/app/server/data\", dbFile), { readonly: true });
      for (const table of [\"customers\", \"client_profiles\", \"payments\"]) {
        const row = db.prepare(\"SELECT COUNT(*) AS n FROM \" + table).get();
        console.log(\"  \" + table + \"=\" + row.n);
      }
    '

    traefik_home=\$(curl -sk -o /dev/null -w '%{http_code}' -H 'Host: gateway.xlaunch.work' https://127.0.0.1:443/)
    traefik_portal=\$(curl -sk -o /dev/null -w '%{http_code}' -H 'Host: gateway.xlaunch.work' https://127.0.0.1:443/portal)
    traefik_livez=\$(curl -sk -o /dev/null -w '%{http_code}' -H 'Host: gateway.xlaunch.work' https://127.0.0.1:443/livez)
    echo \"Local Traefik probes: /=\$traefik_home /portal=\$traefik_portal /livez=\$traefik_livez\"
  "
  local pub_code
  pub_code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 15 "${PUBLIC_BASE_URL}/" || echo '000')"
  echo "Public edge (${PUBLIC_BASE_URL}/): HTTP ${pub_code}"
}

remote_swap() {
  local target_tag="$1"
  local ts
  ts="$(date -u +%Y%m%dT%H%M%SZ)"
  echo "==> Swapping $APP_UUID on $SLVDEV_HOST to tag '$target_tag'..."
  remote "
    set -euo pipefail
    docker image inspect \"${REGISTRY_IMAGE}:${target_tag}\" >/dev/null 2>&1 || docker pull \"${REGISTRY_IMAGE}:${target_tag}\" >/dev/null

    cd \"${APP_DIR}\"
    prev_image=\$(grep -E '^[[:space:]]*image:' docker-compose.yaml | head -n 1 | sed -E \"s/.*image:[[:space:]]*'?([^' ]+)'?.*/\\1/\")
    prev_tag=\"\${prev_image##*:}\"
    cid=\$(docker ps --filter \"name=${APP_UUID}\" -q | head -n 1)

    pre_customers=0
    if [ -n \"\$cid\" ]; then
      pre_customers=\$(docker exec \"\$cid\" node -e '
        const fs = require(\"fs\"), path = require(\"path\"), Database = require(\"better-sqlite3\");
        const dbFile = fs.readdirSync(\"/app/server/data\").find(f => f.endsWith(\".db\"));
        const db = new Database(path.join(\"/app/server/data\", dbFile), { readonly: true });
        console.log(db.prepare(\"SELECT COUNT(*) AS n FROM customers\").get().n);
      ')
    fi

    backup_dir=\"/Users/gridframe/gridframes-server/backups/gateway-${ts}-\${prev_tag:-unknown}\"
    mkdir -p \"\$backup_dir\"
    chmod 700 \"\$backup_dir\"
    cp docker-compose.yaml \"\$backup_dir/docker-compose.yaml\"
    cp .env \"\$backup_dir/.env\"
    chmod 600 \"\$backup_dir/.env\"
    docker run --rm -v \"${VOLUME_NAME}:/src:ro\" -v \"\$backup_dir:/dst\" alpine:3.20 sh -c 'tar -czf /dst/gateway-data.tar.gz -C /src .'
    echo \"Snapshot created at \$backup_dir (pre_customers=\$pre_customers)\"

    ensure_env() {
      local k=\"\$1\" v=\"\$2\"
      if grep -qE \"^\${k}=\" .env; then
        sed -i '' \"s|^\${k}=.*|\${k}=\${v}|\" .env
      else
        printf '\\n%s=%s\\n' \"\$k\" \"\$v\" >> .env
      fi
    }
    ensure_env 'PUBLIC_URL' '${PUBLIC_BASE_URL}'
    ensure_env 'DISABLE_ADMIN_SURFACE' '${DISABLE_ADMIN_SURFACE_VAL}'
    ensure_env 'DASHBOARD_ORIGINS' '${DASHBOARD_ORIGINS_VAL}'
    ensure_env 'XLAUNCH_PORTAL_URL' '${XLAUNCH_PORTAL_URL_VAL}'
    ensure_env 'BILLING_STARTER_CREDIT_USD' '${BILLING_STARTER_CREDIT_USD_VAL}'
    chmod 600 .env

    sed -i '' -E \"s|^([[:space:]]*image:[[:space:]]*)'?[^' ]+'?|\\1'${REGISTRY_IMAGE}:${target_tag}'|\" docker-compose.yaml
    sed -i '' -E \"s|^([[:space:]]*)external:[[:space:]]*false|\\1external: true|\" docker-compose.yaml

    rollback_swap() {
      echo 'ERROR: post-swap verification failed; rolling back to' \"\$prev_tag\" >&2
      cp \"\$backup_dir/docker-compose.yaml\" \"${APP_DIR}/docker-compose.yaml\"
      docker compose up -d --pull never --force-recreate >/dev/null
      docker exec xlaunch-db psql -U xlaunch -d xlaunch -c \"UPDATE applications SET docker_registry_image_tag='\${prev_tag}' WHERE uuid='${APP_UUID}';\" >/dev/null
    }

    docker compose up -d --pull never --force-recreate
    docker exec xlaunch-db psql -U xlaunch -d xlaunch -c \"UPDATE applications SET docker_registry_image_tag='${target_tag}' WHERE uuid='${APP_UUID}';\" >/dev/null

    ready=0
    for _ in \$(seq 1 15); do
      new_cid=\$(docker ps --filter \"name=${APP_UUID}\" -q | head -n 1)
      if [ -n \"\$new_cid\" ]; then
        livez=\$(curl -sk -o /dev/null -w '%{http_code}' -H 'Host: gateway.xlaunch.work' https://127.0.0.1:443/livez || echo 000)
        if [ \"\$livez\" = '200' ]; then
          ready=1
          break
        fi
      fi
      sleep 2
    done
    [ \"\$ready\" = '1' ] || { rollback_swap; exit 1; }

    portal_code=\$(curl -sk -o /dev/null -w '%{http_code}' -H 'Host: gateway.xlaunch.work' https://127.0.0.1:443/portal)
    admin_code=\$(curl -sk -o /dev/null -w '%{http_code}' -H 'Host: gateway.xlaunch.work' https://127.0.0.1:443/api/auth/status)
    expected_admin_code='200'
    if [ '${DISABLE_ADMIN_SURFACE_VAL}' = 'true' ]; then
      expected_admin_code='404'
    fi
    post_customers=\$(docker exec \"\$new_cid\" node -e '
      const fs = require(\"fs\"), path = require(\"path\"), Database = require(\"better-sqlite3\");
      const dbFile = fs.readdirSync(\"/app/server/data\").find(f => f.endsWith(\".db\"));
      const db = new Database(path.join(\"/app/server/data\", dbFile), { readonly: true });
      console.log(db.prepare(\"SELECT COUNT(*) AS n FROM customers\").get().n);
    ')
    echo \"Post-swap gates: /livez=200 /portal=\$portal_code /api/auth/status=\$admin_code customers=\$post_customers\"
    [ \"\$portal_code\" = '200' ] || { rollback_swap; exit 1; }
    [ \"\$admin_code\" = \"\$expected_admin_code\" ] || { rollback_swap; exit 1; }
    [ \"\$post_customers\" -ge \"\$pre_customers\" ] || { rollback_swap; exit 1; }
    cors_apex=\$(curl -skI -H 'Host: gateway.xlaunch.work' -H 'Origin: https://xlaunch.work' https://127.0.0.1:443/customer-api/me | tr -d '\\r' | awk -F': ' 'tolower(\$1)==\"access-control-allow-origin\"{print \$2}')
    cors_www=\$(curl -skI -H 'Host: gateway.xlaunch.work' -H 'Origin: https://www.xlaunch.work' https://127.0.0.1:443/customer-api/me | tr -d '\\r' | awk -F': ' 'tolower(\$1)==\"access-control-allow-origin\"{print \$2}')
    echo \"Post-swap CORS: apex=\${cors_apex:-<missing>} www=\${cors_www:-<missing>}\"
    [ \"\$cors_apex\" = 'https://xlaunch.work' ] || { rollback_swap; exit 1; }
    [ \"\$cors_www\" = 'https://www.xlaunch.work' ] || { rollback_swap; exit 1; }
    signup_check=\$(curl -sk -o /dev/null -w '%{http_code}' -H 'Host: gateway.xlaunch.work' -H 'Content-Type: application/json' -d '{\"email\":\"invalid\",\"password\":\"short\"}' https://127.0.0.1:443/customer-api/signup)
    catalog_check=\$(curl -sk -o /dev/null -w '%{http_code}' -H 'Host: gateway.xlaunch.work' https://127.0.0.1:443/customer-api/catalog)
    echo \"Post-swap customer gates: /customer-api/signup(invalid)=\$signup_check /customer-api/catalog=\$catalog_check\"
    [ \"\$signup_check\" = '400' ] || { rollback_swap; exit 1; }
    [ \"\$catalog_check\" = '200' ] || { rollback_swap; exit 1; }
    echo \"Deploy verified cleanly on ${SLVDEV_HOST}: tag=${target_tag}\"
  "
}

deploy_from_git() {
  local tag="$1"
  local skip_checks="$2"

  if [ "$skip_checks" != '1' ]; then
    echo '==> Running local production dependency audit + build...'
    (
      cd "$ROOT_DIR"
      npm audit --omit=dev --audit-level=high
      npm run build
    )
  fi

  echo "==> Streaming HEAD archive to ${SLVDEV_HOST} and building ${REGISTRY_IMAGE}:${tag}..."
  local remote_src="/tmp/gw-build-${tag}"
  git -C "$ROOT_DIR" archive --format=tar.gz HEAD | ssh -o BatchMode=yes "$SLVDEV_HOST" "
    $REMOTE_PATH_EXPORT
    set -euo pipefail
    rm -rf \"$remote_src\"
    mkdir -p \"$remote_src\"
    tar -xzf - -C \"$remote_src\"
    trap 'rm -rf \"$remote_src\"' EXIT
    docker build -t \"${REGISTRY_IMAGE}:${tag}\" \"$remote_src\"
    docker push \"${REGISTRY_IMAGE}:${tag}\"
  "

  remote_swap "$tag"
}

MODE='--check'
TAG=''
SKIP_LOCAL_CHECKS=0

while [ $# -gt 0 ]; do
  case "$1" in
    --check|--deploy|--remote-swap|--rollback)
      MODE="$1"
      shift
      if [ "$MODE" = '--remote-swap' ] || [ "$MODE" = '--rollback' ]; then
        TAG="${1:?missing tag argument}"
        shift
      fi
      ;;
    --tag)
      TAG="${2:?missing value for --tag}"
      shift 2
      ;;
    --skip-local-checks)
      SKIP_LOCAL_CHECKS=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

case "$MODE" in
  --check)
    check_host
    ;;
  --deploy)
    TAG="${TAG:-$(git -C "$ROOT_DIR" rev-parse --short HEAD)}"
    deploy_from_git "$TAG" "$SKIP_LOCAL_CHECKS"
    ;;
  --remote-swap|--rollback)
    remote_swap "$TAG"
    ;;
esac
