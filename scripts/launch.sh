#!/bin/zsh
# The mail core's process: the ProgramArguments of its LaunchAgent, run through `current`. It names the version after
# the release directory, reads its secrets and hands over to Bun. PORT, HOST, APP_ENV, PGHOST and PGUSER come from the
# plist. Anything missing ends in one line and exit 78, which launchd retries slowly. No secret value is printed.
set -u

refuse() { print -u2 "mail-core: $*; refusing to start"; exit 78; }

release="${0:A:h:h}"  # :A resolves `current`, so a later switch does not move a running process
sha="${release:t}"
[[ ${#sha} == 40 && "$sha" != *[^0-9a-f]* ]] || refuse "${release} is not a release directory named after a commit"

# The host file names where the tokens live (MAIL_CORE_TOKEN_<NAME>=<reference>): this repo is public and names no secret.
tpl="$HOME/.mail-core/env.tpl"
[[ -f "$tpl" ]] || refuse "$tpl is missing"
command -v pg_isready >/dev/null || refuse "pg_isready is not on PATH"
pg_isready -q -h "${PGHOST:-/tmp}" || refuse "Postgres does not accept connections"
exports=$(secrets-run export --env-file="$tpl" 2>/dev/null) || refuse "a reference in $tpl does not resolve"
eval "$exports"

# One <name>:<token> pair per MAIL_CORE_TOKEN_<NAME>. The variables are unset, so only the joined list reaches Bun.
tokens=()
for var in ${(k)parameters}; do
  [[ "$var" == MAIL_CORE_TOKEN_* ]] || continue
  [[ -n "${(P)var}" ]] && tokens+=("${${var#MAIL_CORE_TOKEN_}:l}:${(P)var}")
  unset "$var"
done
(( ${#tokens} )) || refuse "$tpl gives no MAIL_CORE_TOKEN_<NAME>"

export GIT_SHA="$sha"
export MAIL_CORE_TOKENS="${(j:,:)tokens}"
# A peer login over the socket: no password, the host and the role are PGHOST and PGUSER.
export DATABASE_URL="postgres:///mail"
# Elysia reads it to leave schema details out of a 422.
export NODE_ENV=production

cd "$release" || refuse "cannot enter ${release}"
exec bun apps/mail-core/src/index.ts
