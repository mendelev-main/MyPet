#!/usr/bin/env bash
set -euo pipefail

if [[ $EUID -ne 0 ]]; then
  echo 'Run with sudo on the My Pet VPS.' >&2
  exit 1
fi

source_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
container=mpos-postgres
export FLYWAY_URL=jdbc:postgresql://mypet-postgres:5432/mypet
export FLYWAY_USER FLYWAY_PASSWORD
FLYWAY_USER=$(docker exec "$container" sh -ec 'printf "%s" "$POSTGRES_USER"')
FLYWAY_PASSWORD=$(docker exec "$container" sh -ec 'printf "%s" "$POSTGRES_PASSWORD"')
[[ -n "$FLYWAY_USER" && -n "$FLYWAY_PASSWORD" ]]
docker network inspect mypet-db >/dev/null

psql_mypet() {
  docker exec "$container" psql -X -v ON_ERROR_STOP=1 -At -U "$FLYWAY_USER" -d mypet -c "$1"
}

[[ $(psql_mypet "SELECT to_regclass('mypet.pet_shares') IS NOT NULL AND to_regclass('mypet.accounts') IS NOT NULL;") == t ]]
history=$(psql_mypet "SELECT to_regclass('mypet.flyway_schema_history') IS NOT NULL;")
if [[ "$history" == f ]]; then
  [[ $(psql_mypet "SELECT NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='mypet' AND table_name='pet_shares' AND column_name='full_access');") == t ]]
fi

umask 077
install -d -m 700 /opt/mypet/backups
backup=$(mktemp /opt/mypet/backups/before-flyway.XXXXXX)
if ! docker exec "$container" pg_dump -Fc -U "$FLYWAY_USER" -d mypet > "$backup"; then
  rm -f -- "$backup"
  exit 1
fi

flyway=(docker run --rm --network mypet-db
  -e FLYWAY_URL -e FLYWAY_USER -e FLYWAY_PASSWORD
  -e FLYWAY_DEFAULT_SCHEMA=mypet -e FLYWAY_CONNECT_RETRIES=5
  -v "$source_dir/db/flyway:/flyway/sql:ro" redgate/flyway:11.20.0)
if [[ "$history" == f ]]; then
  "${flyway[@]}" -baselineVersion=1 baseline
fi
"${flyway[@]}" migrate
"${flyway[@]}" validate
echo "My Pet migrated. Backup: $backup"
