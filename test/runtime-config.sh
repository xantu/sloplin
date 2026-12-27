#!/bin/sh
set -eu

image=${1:?Pass the image name}
script=/docker-entrypoint.d/40-configure-server.sh

default=$(docker run --rm --entrypoint sh "$image" -c "$script && cat /tmp/sloplin-config.txt")
[ "$default" = "false" ]
preset=$(docker run --rm -e JOPLIN_SERVER_URL=https://joplin.example.com --entrypoint sh "$image" -c "$script && cat /tmp/sloplin-config.txt")
[ "$preset" = "$(printf 'false\nhttps://joplin.example.com')" ]

if output=$(docker run --rm -e LOCK_SERVER_URL=true --entrypoint sh "$image" -c "$script" 2>&1); then
  echo "LOCK_SERVER_URL without JOPLIN_SERVER_URL unexpectedly succeeded." >&2
  exit 1
fi
printf '%s\n' "$output" | grep -q 'requires JOPLIN_SERVER_URL'
if output=$(docker run --rm -e LOCK_SERVER_URL=yes --entrypoint sh "$image" -c "$script" 2>&1); then
  echo "Invalid LOCK_SERVER_URL unexpectedly succeeded." >&2
  exit 1
fi
printf '%s\n' "$output" | grep -q 'must be true or false'
if output=$(docker run --rm -e "JOPLIN_SERVER_URL=$(printf 'https://joplin.example.com\nunexpected')" --entrypoint sh "$image" -c "$script" 2>&1); then
  echo "A multiline JOPLIN_SERVER_URL unexpectedly succeeded." >&2
  exit 1
fi
printf '%s\n' "$output" | grep -q 'must not contain line breaks'

container=$(docker run -d --rm -p 127.0.0.1::8080 \
  -e JOPLIN_SERVER_URL=https://joplin.example.com -e LOCK_SERVER_URL=true "$image")
trap 'docker stop "$container" >/dev/null' EXIT
address=$(docker port "$container" 8080/tcp)
attempt=0
until response=$(curl -fsS "http://$address/sloplin-config.txt"); do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 20 ]; then
    docker logs "$container"
    exit 1
  fi
  sleep 1
done
[ "$response" = "$(printf 'true\nhttps://joplin.example.com')" ]
curl -fsSI "http://$address/sloplin-config.txt" | grep -qi '^Cache-Control: no-store'
echo "Runtime configuration checks passed."
