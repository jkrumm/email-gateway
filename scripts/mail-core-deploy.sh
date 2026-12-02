#!/usr/bin/env bash
# Deploy and probe the mail core on the mini, where launchd runs it. The VPS is deployed by CI on push, not here.
#
#   mail-core-deploy.sh [deploy]   release origin/master and switch to it; back to the last healthy release if it never answers
#   mail-core-deploy.sh verify     read-only: the service is loaded, healthy on the recorded commit, and /accounts needs a token
#   mail-core-deploy.sh version    print the recorded commit
#
#   ~/.mail-core/releases/<sha>   a clean export of that commit with its own node_modules
#   ~/.mail-core/current          the release launchd runs
#   ~/.mail-core/deployed-sha     the last commit that answered healthy
#   ~/.local/bin/mail             a link to the CLI of the release launchd runs
#
# DRY_RUN=1 prints what a deploy would do and changes nothing. The MAIL_CORE_* variables are for the test.
set -uo pipefail
# Appended, so that what the caller put on PATH wins.
PATH="$PATH:$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin"

# The LaunchAgent is installed by the host's dotfiles as <reverse-domain>.mail-core; its Label is read from the plist,
# so this public repo names no account.
AGENTS_DIR="${MAIL_CORE_AGENTS_DIR:-$HOME/Library/LaunchAgents}"
PLIST=$(ls "$AGENTS_DIR"/*.mail-core.plist 2>/dev/null | head -n 1)
LABEL=$(basename "${PLIST:-unknown.mail-core.plist}" .plist)
REPO="${MAIL_CORE_REPO:-$(cd "$(dirname "$0")/.." && pwd)}"
ROOT="${MAIL_CORE_ROOT:-$HOME/.mail-core}"
RELEASES="$ROOT/releases"
CURRENT="$ROOT/current"
MARKER="$ROOT/deployed-sha"
CLI_LINK="$HOME/.local/bin/mail"
BASE_URL=http://127.0.0.1:7742 # the plist's PORT
HEALTH_WAIT_SECS="${MAIL_CORE_HEALTH_WAIT_SECS:-90}" # migrations run at boot
KEEP_RELEASES=3
DOMAIN="gui/$(id -u)"

log() { echo "[deploy] $*"; }
warn() { echo "[deploy] WARNING: $*" >&2; }
die() {
  echo "[deploy] ERROR: $*" >&2
  exit 1
}

loaded() { launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; }
deployed_sha() { [[ -s "$MARKER" ]] && head -n 1 "$MARKER"; }
health() { curl -fsS -m 2 "$BASE_URL/health" 2>/dev/null; }
healthy_on() { # <body> <sha>
  [[ "$1" == *'"status":"ok"'* && "$1" == *"\"version\":\"$2\""* ]]
}

wait_healthy() { # <sha>
  local deadline=$((SECONDS + HEALTH_WAIT_SECS))
  while ((SECONDS < deadline)); do
    healthy_on "$(health)" "$1" && return 0
    sleep 1
  done
  return 1
}

# A rename over the old link: `current` always names a release.
switch_current() { # <sha>
  local next="$CURRENT.next"
  rm -f "$next" && ln -s "releases/$1" "$next" || return 1
  # BSD mv needs -h and GNU mv -T to replace a link to a directory instead of moving into it.
  mv -fh "$next" "$CURRENT" 2>/dev/null || mv -fT "$next" "$CURRENT"
}

restart() {
  if loaded; then
    launchctl kickstart -k "$DOMAIN/$LABEL"
  else
    launchctl bootstrap "$DOMAIN" "$PLIST"
  fi
}

build_release() { # <sha>
  local release="$RELEASES/$1"
  # `.complete` is written last: a release that has it is never rebuilt, so the running one is never touched.
  [[ -f "$release/.complete" ]] && return 0
  rm -rf "${release:?}"
  mkdir -p "$release" || return 1
  log "building release $1"
  if git -C "$REPO" archive "$1" | tar -x -C "$release" &&
    (cd "$release" && bun install --frozen-lockfile) &&
    touch "$release/.complete"; then
    return 0
  fi
  rm -rf "${release:?}"
  return 1
}

# Keeps the newest releases by their last deploy, and always the live one and the one to go back to.
prune() { # <live sha> <previous sha>
  local kept=1 sha
  [[ -n "$2" ]] && kept=2
  # shellcheck disable=SC2012 # the names are commit shas
  for sha in $(cd "$RELEASES" && ls -1t -- */.complete 2>/dev/null | sed 's|/.complete$||'); do
    [[ "$sha" == "$1" || "$sha" == "$2" ]] && continue
    if ((kept < KEEP_RELEASES)); then
      kept=$((kept + 1))
    else
      rm -rf "${RELEASES:?}/$sha"
    fi
  done
}

roll_back() { # <failed sha> <previous sha>
  echo "[deploy] ERROR: $1 did not answer healthy within ${HEALTH_WAIT_SECS}s; last answer: $(health || echo none)" >&2
  tail -n 20 "$HOME/Library/Logs/mail-core.err.log" >&2 2>/dev/null
  if [[ -n "$2" ]]; then
    switch_current "$2" || die "could not switch current back to $2"
    restart || die "current is back on $2, but the service did not restart"
    wait_healthy "$2" || die "current is back on $2, which does not answer healthy either"
    die "deploy of $1 failed; $2 runs again"
  fi
  if [[ "$(deployed_sha)" == "$1" ]]; then
    die "$1 is the recorded release and there is no other one to go back to"
  fi
  # Nothing healthy ever ran: unload, rather than let launchd start a broken release forever.
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null
  rm -f "$CURRENT"
  die "deploy of $1 failed and there is no previous release; the service is unloaded"
}

# The CLI is a link into the live release. A regular file there is not ours, so it stays and only a warning says so.
link_cli() {
  if [[ -e "$CLI_LINK" && ! -L "$CLI_LINK" ]]; then
    warn "$CLI_LINK is a regular file, not a link; left as it is"
    return 0
  fi
  mkdir -p "$(dirname "$CLI_LINK")" && ln -sfn "$ROOT/current/bin/mail" "$CLI_LINK" || warn "could not link $CLI_LINK"
}

deploy() {
  local sha previous=""
  if [[ -z "${DRY_RUN:-}" ]]; then
    git -C "$REPO" fetch --quiet origin master || die "git fetch origin master failed"
  fi
  sha=$(git -C "$REPO" rev-parse --verify --quiet origin/master) || die "no origin/master in $REPO"
  previous=$(deployed_sha)
  [[ "$previous" != "$sha" && -f "$RELEASES/$previous/.complete" ]] || previous=""

  if [[ -n "${DRY_RUN:-}" ]]; then
    log "dry run, nothing is changed (origin/master as last fetched)"
    git -C "$REPO" merge-base --is-ancestor HEAD origin/master ||
      log "would refuse: HEAD of $REPO is not on origin/master"
    log "release $sha into $RELEASES/$sha and run bun install --frozen-lockfile in it"
    log "point $CURRENT at it and $(loaded && echo "restart" || echo "load") $LABEL"
    log "wait up to ${HEALTH_WAIT_SECS}s for $BASE_URL/health to report it, then write $MARKER"
    log "link $CLI_LINK to $ROOT/current/bin/mail"
    log "if it does not: $([[ -n "$previous" ]] && echo "back to $previous" || echo "no earlier healthy release to go back to")"
    return 0
  fi

  git -C "$REPO" merge-base --is-ancestor HEAD origin/master || die "HEAD of $REPO is not on origin/master"
  [[ -f "$PLIST" ]] || die "$PLIST is not installed on this host"
  build_release "$sha" || die "building release $sha failed; nothing was switched"

  log "switching to $sha"
  switch_current "$sha" || die "could not point current at $sha"
  if ! { restart && wait_healthy "$sha"; }; then
    roll_back "$sha" "$previous"
  fi

  echo "$sha" >"$MARKER.next" && mv -f "$MARKER.next" "$MARKER" || die "$sha runs, but writing $MARKER failed"
  touch "$RELEASES/$sha/.complete"
  link_cli
  prune "$sha" "$previous"
  log "$sha runs"
}

version() {
  deployed_sha || {
    echo "no deploy recorded: $MARKER is missing or empty" >&2
    return 1
  }
}

# The link resolves into the root when its target is one of the root's releases.
cli_linked() {
  local target
  target=$(readlink "$CLI_LINK") && [[ "$target" == "$ROOT/"* ]]
}

verify() {
  local sha body code
  sha=$(version) || return 1
  loaded || die "$LABEL is not loaded"
  body=$(health) || die "$BASE_URL/health does not answer 200"
  healthy_on "$body" "$sha" || die "health is not ok on $sha: $body"
  code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "$BASE_URL/accounts")
  [[ "$code" == 401 ]] || die "GET /accounts without a token answered $code, not 401"
  cli_linked || die "$CLI_LINK does not resolve into $ROOT"
  log "verified: $sha is healthy, its accounts need a token, and the CLI is linked"
}

case "${1:-deploy}" in
  deploy) deploy ;;
  verify) verify ;;
  version) version ;;
  *) die "unknown command: $1" ;;
esac
