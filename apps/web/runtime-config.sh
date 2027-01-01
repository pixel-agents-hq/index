#!/bin/sh
# Runs from the nginx image's /docker-entrypoint.d before nginx starts, and
# writes the /config.js that every page of this image loads ahead of its bundle
# (see vite.config.ts's runtimeConfigScript). That is what lets one published
# image serve any deployment: the API's address is an environment variable of
# the container, not part of the build.
set -eu

url="${API_BASE_URL:-}"

if [ -z "$url" ]; then
  echo "runtime-config: API_BASE_URL is not set, using the address this image was built with (http://localhost:3000 if none)."
  config='{}'
# The value ends up inside a script, so this is an allowlist rather than an
# escape: nothing it accepts can close the string literal. `tr` because grep
# matches line by line, and would accept a value with one good line in it.
elif printf '%s' "$url" | tr '\n' ' ' | LC_ALL=C grep -Eq '^https?://([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(:[0-9]+)?(/[A-Za-z0-9._~-]+)*$'; then
  echo "runtime-config: API_BASE_URL is $url"
  config="{ apiBaseUrl: \"$url\" }"
else
  echo "runtime-config: API_BASE_URL must look like https://api.example.com (http or https, no trailing slash, query or credentials)." >&2
  exit 1
fi

# /tmp is the one path the container writes to, so it works with a read-only
# root filesystem. nginx.conf serves the file from here.
echo "window.__PIXEL_INDEX_CONFIG__ = $config;" > /tmp/config.js
