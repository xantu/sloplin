#!/bin/sh
set -eu

server_url=${JOPLIN_SERVER_URL:-}
locked=${LOCK_SERVER_URL:-false}

case "$locked" in
  true|false) ;;
  *) echo "LOCK_SERVER_URL must be true or false." >&2; exit 1 ;;
esac

case "$server_url" in
  *'
'*|*"$(printf '\r')"*) echo "JOPLIN_SERVER_URL must not contain line breaks." >&2; exit 1 ;;
esac

if [ "$locked" = true ]; then
  case "$server_url" in
    *[![:space:]]*) ;;
    *) echo "LOCK_SERVER_URL=true requires JOPLIN_SERVER_URL." >&2; exit 1 ;;
  esac
fi

printf '%s\n%s' "$locked" "$server_url" > /tmp/sloplin-config.txt
