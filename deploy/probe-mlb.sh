#!/usr/bin/env bash
# Prints the HTTP status statsapi.mlb.com gives this machine for four header profiles (curl only).
# Usage: bash deploy/probe-mlb.sh     All 200: headers are fine. All 406: this address is refused whatever is sent.
U='https://statsapi.mlb.com/api/v1/schedule?sportId=1&season=2026&gameType=R,F,D,L,W&hydrate=team'
UA='speedy-sports-props/1.0 (personal stats dashboard)'
p() { n="$1"; shift; printf '%-28s %s\n' "$n" "$(curl -s -o /dev/null -m 60 -w '%{http_code} (http/%{http_version}, %{size_download} bytes)' "$@" "$U")"; }
p 'curl defaults'
p 'old client (node fetch)' --http1.1 -A "$UA" -H 'accept: application/json' -H 'accept-language: *' -H 'sec-fetch-mode: cors' -H 'accept-encoding: gzip, deflate'
p 'new client, profile fetch' --http1.1 -A "$UA" -H 'accept: application/json, text/plain, */*' -H 'accept-language: en-US,en;q=0.9' -H 'sec-fetch-mode: cors' -H 'accept-encoding: gzip, deflate'
p 'new client, profile minimal' --http1.1 -A 'Mozilla/5.0 (compatible; speedy-sports-props/1.0)' -H 'accept: */*' -H 'accept-encoding: gzip'
