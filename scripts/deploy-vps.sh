#!/usr/bin/env bash
# Install as /opt/mypet/scripts/deploy-vps.sh, root-owned mode 0755.
set -euo pipefail

[[ $(id -u) == 0 ]] || exit 1
[[ $# == 1 && $1 =~ ^[0-9a-f]{40}$ ]] || exit 2
sha=$1
base=/opt/mypet
checkout=$base/app
envfile=$base/app.env
ca=$base/supabase-ca.crt
image="mypet-app:$sha"
live=mypet-web
previous=mypet-web-previous
candidate=mypet-web-candidate

exec 9>"$base/deploy.lock"
flock -w 300 9
[[ $(stat -c '%u:%a' "$envfile") == '0:600' ]]

git -C "$checkout" fetch origin main
[[ $(git -C "$checkout" rev-parse origin/main) == "$sha" ]] || {
  echo 'The requested release is no longer the tip of main.' >&2
  exit 1
}

directory=$(mktemp -d "$base/build.XXXXXXXX")
trap 'docker rm -f "$candidate" >/dev/null 2>&1 || true; rm -rf "$directory"' EXIT
git -C "$checkout" archive "$sha" | tar -xf - -C "$directory"
docker build --label "org.opencontainers.image.revision=$sha" -t "$image" "$directory"

function health() {
  local url=$1
  for _ in {1..20}; do
    if curl --fail --silent --max-time 4 "$url" >/dev/null; then return 0; fi
    sleep 2
  done
  return 1
}

runtime=(--env-file "$envfile" --read-only --cap-drop ALL --security-opt no-new-privileges)
if grep -Fxq 'DATABASE_PRIVATE_DOCKER=true' "$envfile"; then
  [[ $(docker network inspect --format '{{.Internal}}' mypet-db) == true ]]
  if ! docker network inspect mypet-egress >/dev/null 2>&1; then
    docker network create mypet-egress >/dev/null
  fi
  [[ $(docker network inspect --format '{{.Driver}}:{{.Internal}}' mypet-egress) == bridge:false ]]
  runtime+=(--network name=mypet-egress,gw-priority=1 --network mypet-db)
else
  [[ $(stat -c '%u:%a' "$ca") == '0:644' ]]
  runtime+=(--mount "type=bind,src=$ca,dst=/etc/ssl/mypet-supabase-ca.crt,readonly")
fi
docker rm -f "$candidate" >/dev/null 2>&1 || true
docker run -d --name "$candidate" "${runtime[@]}" -p 127.0.0.1::3000 "$image" >/dev/null
candidate_port=$(docker port "$candidate" 3000/tcp)
health "http://$candidate_port/healthz" || {
  echo 'Candidate could not reach its database or did not become ready.' >&2
  exit 1
}
docker rm -f "$candidate" >/dev/null

docker rm -f "$previous" >/dev/null 2>&1 || true
if docker container inspect "$live" >/dev/null 2>&1; then
  docker stop "$live" >/dev/null
  docker rename "$live" "$previous"
fi

if docker run -d --name "$live" --restart unless-stopped "${runtime[@]}" -p 127.0.0.1:3011:3000 "$image" >/dev/null &&
   health http://127.0.0.1:3011/healthz &&
   [[ $(docker inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$live") == "$sha" ]]; then
  docker rm "$previous" >/dev/null 2>&1 || true
  printf 'Deployed %s\n' "$sha"
else
  docker rm -f "$live" >/dev/null 2>&1 || true
  if docker container inspect "$previous" >/dev/null 2>&1; then
    docker rename "$previous" "$live"
    docker start "$live" >/dev/null
  fi
  exit 1
fi
