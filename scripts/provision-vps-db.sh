#!/usr/bin/env bash
# Run once as root on the VPS from a trusted checkout.
set -euo pipefail
umask 077
[[ $(id -u) == 0 && $# == 2 && $2 =~ ^https://[a-zA-Z0-9.-]+$ ]] || exit 2
container=$1
origin=$2
root=/opt/mypet
state=$root/db-provision
schema=$(dirname -- "$(realpath -- "$0")")/../supabase/migrations/20261210115253_mypet_server_schema.sql
install -d -o root -g root -m 755 "$root"
exec 9>"$root/db-provision.lock"
flock -w 60 9
admin=$(docker exec "$container" sh -ec 'printf "%s" "$POSTGRES_USER"')
[[ -n "$admin" ]]
db() {
  local name=$1
  shift
  docker exec -i "$container" psql -X -U "$admin" -d "$name" -v ON_ERROR_STOP=1 "$@"
}
if [[ ! -e "$state" ]]; then
  [[ $(db postgres -Atc "select count(*) from pg_database where datname='mypet'") == 0 ]]
  [[ $(db postgres -Atc "select count(*) from pg_roles where rolname='mypet_app'") == 0 ]]
  [[ ! -e "$root/app.env" ]]
  [[ -f "$schema" ]]
  openssl rand -hex 32 > "$state"
fi
password=$(cat "$state")
[[ "$password" =~ ^[a-f0-9]{64}$ ]]
if [[ $(db postgres -Atc "select count(*) from pg_database where datname='mypet'") == 0 ]]; then
  db postgres -c 'CREATE DATABASE mypet'
fi
db postgres -c 'REVOKE ALL ON DATABASE mypet FROM PUBLIC'
if [[ $(db mypet -Atc "select count(*) from pg_namespace where nspname='mypet'") == 0 ]]; then
  # The hosted migration additionally names roles specific to Supabase.
  sed 's/from public, anon, authenticated, service_role;/from public;/' "$schema" | db mypet -1 -f -
fi
{
  printf "ALTER ROLE mypet_app LOGIN PASSWORD '%s';\n" "$password"
  printf '%s\n' 'GRANT CONNECT ON DATABASE mypet TO mypet_app;'
} | db mypet -1 -f -

db mypet -1 -f - < "$(dirname -- "$schema")/../../db/migrations/001_shared_pets.sql"

if ! docker network inspect mypet-db >/dev/null 2>&1; then
  docker network create --internal mypet-db >/dev/null
fi
[[ $(docker network inspect --format '{{.Internal}}' mypet-db) == true ]]
if [[ $(docker inspect --format '{{if index .NetworkSettings.Networks "mypet-db"}}yes{{end}}' "$container") != yes ]]; then
  docker network connect --alias mypet-postgres mypet-db "$container"
fi

if [[ ! -e "$root/app.env" ]]; then
  printf 'APP_ORIGIN=%s\nDATABASE_PRIVATE_DOCKER=true\nDATABASE_URL=postgresql://mypet_app:%s@mypet-postgres:5432/mypet\n' "$origin" "$password" > "$root/app.env"
fi
grep -Fxq 'DATABASE_PRIVATE_DOCKER=true' "$root/app.env"
echo 'My Pet database and private Docker network are ready.'
