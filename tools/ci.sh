#!/usr/bin/env bash
# This repository's checks and releases, run from a machine of ours.
#
# The repository is public and GitHub Actions is off in it: none of our jobs
# runs on a GitHub-hosted runner, and a self-hosted runner registered to a
# public repository takes a stranger's pull request once somebody approves its
# run. So nothing here starts by itself, and nothing a fork holds is ever run:
# a ref is read from this repository's own branches and tags.
#
#   tools/ci.sh check [<ref>]    lint, build and test a branch, a tag or a commit
#                                of this repository (default: main), and compare
#                                the tools the CLI calls with the list ZeroMind
#                                serves today
#   tools/ci.sh release <vX.Y.Z> check the tag, pack the CLI and the agent
#                                plugins, and attach them to its GitHub release
#   tools/ci.sh npm <vX.Y.Z>     publish the tag to npm under both names, with
#                                the token in NODE_AUTH_TOKEN
#   tools/ci.sh matrix [<profile>...]
#                                the platform matrix against the live line
#                                (podman; every profile when none is named)
#
# Each command clones the ref and runs it in a container made for that run: no
# directory of the machine is mounted into it, it is given no GitHub
# credential, and it is removed at the end. `release` attaches with this
# machine's `gh`, outside the container.
set -euo pipefail

REPO=OrigoZero/zeromind-plugin
IMAGE="${ZERO_CI_IMAGE:-docker.io/library/node:20-bookworm}"
ENGINE="${ZERO_CI_ENGINE:-$(command -v podman || command -v docker || true)}"

usage() { sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 2; }

work="$(mktemp -d)"
box=""
cleanup() {
  [ -z "$box" ] || "$ENGINE" rm -f "$box" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

# The ref as this repository itself holds it. A clone fetches branches and
# tags; a fork's commits are under refs/pull and are not among them.
fetch() {
  git clone -q "https://github.com/$REPO.git" "$work/src"
  local ref="$1" found
  for found in "refs/remotes/origin/$ref" "refs/tags/$ref" "$ref"; do
    if git -C "$work/src" rev-parse -q --verify "$found^{commit}" >/dev/null; then
      git -C "$work/src" checkout -q --detach "$found"
      if [ -z "$(git -C "$work/src" for-each-ref --contains HEAD refs/remotes/origin refs/tags)" ]; then
        break
      fi
      echo "$REPO@$ref is $(git -C "$work/src" rev-parse HEAD)"
      return
    fi
  done
  echo "error: $ref is no branch, tag or commit of $REPO's own" >&2
  exit 1
}

# Run a script over the checkout, as a user of its own, in a fresh container,
# which stays until the next one or the end so that what it made can be copied
# out. $1: the script; the rest: options of the container.
in_container() {
  local script="$1"
  shift
  [ -z "$box" ] || "$ENGINE" rm -f "$box" >/dev/null
  [ -n "$ENGINE" ] || { echo "error: podman or docker is needed" >&2; exit 1; }
  box="$("$ENGINE" create --init --cpus 4 --memory 4g --pids-limit 2048 "$@" "$IMAGE" bash -euo pipefail -c '
    apt-get update -qq && apt-get install -y -qq --no-install-recommends zip >/dev/null
    useradd -m ci && chown -R ci:ci /work
    exec runuser -u ci -- env HOME=/home/ci bash -euo pipefail -c "$0"' "cd /work/src; $script")"
  "$ENGINE" cp "$work/." "$box:/work" >/dev/null
  "$ENGINE" start -a "$box"
}

CHECK='npm ci --no-audit --no-fund; npm run lint; npm run build; npm test; npm run --if-present check:hosted-tools'

check() {
  fetch "${1:-main}"
  in_container "$CHECK"
}

plain_version() {
  [[ "${1:-}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$ ]] || { echo "error: $1 is no vX.Y.Z tag" >&2; exit 2; }
}

release() {
  local tag="${1:-}" version latest
  plain_version "$tag"
  version="${tag#v}"
  fetch "$tag"
  in_container "$CHECK"'
    version=$(node -p "require(\"./package.json\").version")
    test "v$version" = "$TAG" || { echo "tag $TAG is not package.json'"'"'s v$version"; exit 1; }
    mkdir -p /work/out
    npm pack --ignore-scripts
    cp "origozero-zeromind-$version.tgz" "/work/out/zero-cli-$version.tgz"
    cp "origozero-zeromind-$version.tgz" /work/out/zero-cli.tgz
    # The Zero skill listings: the ChatGPT plugin as the ZIP the portal of
    # OpenAI takes, and the xAI catalog entry pinned to the commit of the tag.
    node tools/render-agent-plugins.mjs --check
    (cd dist-publishing/chatgpt-plugin && zip -r -X "/work/out/zero-engine-chatgpt-plugin-$version.zip" plugin.json skills assets)
    node tools/render-agent-plugins.mjs --grok-entry "$(git rev-parse HEAD)" > /work/out/zero-engine-grok-entry.json' \
    -e "TAG=$tag"
  "$ENGINE" cp "$box:/work/out" "$work/out" >/dev/null
  cd "$work/out"
  ls -l
  # Only a plain X.Y.Z tag becomes the release releases/latest serves.
  if [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then latest=--latest; else latest=--latest=false; fi
  if gh release view "$tag" -R "$REPO" >/dev/null 2>&1; then
    gh release upload "$tag" -R "$REPO" "zero-cli-$version.tgz" zero-cli.tgz \
      "zero-engine-chatgpt-plugin-$version.zip" zero-engine-grok-entry.json --clobber
    gh release edit "$tag" -R "$REPO" "$latest"
  else
    gh release create "$tag" -R "$REPO" "zero-cli-$version.tgz" zero-cli.tgz \
      "zero-engine-chatgpt-plugin-$version.zip" zero-engine-grok-entry.json "$latest" --verify-tag \
      --title "zero CLI $version" \
      --notes "Install with Node 20 or newer: \`npm install -g https://github.com/$REPO/releases/download/$tag/zero-cli-$version.tgz\` (or the newest release: \`npm install -g https://github.com/$REPO/releases/latest/download/zero-cli.tgz\`)."
  fi
}

# npm signs provenance only for a build on a hosted CI runner, so the packages
# carry none.
npm_publish() {
  local tag="${1:-}"
  plain_version "$tag"
  : "${NODE_AUTH_TOKEN:?a token that can publish every package of the @origozero npm org}"
  fetch "$tag"
  export NODE_AUTH_TOKEN
  # One build, two names: @origozero/zeromind (what every installed harness
  # config names) and @origozero/zero (what people and agents guess). A name
  # already at this version is left as it is, so a second run finishes the
  # other. The build and its dependencies' install scripts run in a container
  # without the token; the one that has it runs npm over what they built, and
  # npm reads the token from the environment, so no file holds it.
  in_container "$CHECK"'
    version=$(node -p "require(\"./package.json\").version")
    test "v$version" = "$TAG" || { echo "tag $TAG is not package.json'"'"'s v$version"; exit 1; }
    rm -rf node_modules' -e "TAG=$tag"
  rm -rf "$work/src"
  "$ENGINE" cp "$box:/work/src" "$work/src" >/dev/null
  in_container '
    version=${TAG#v}
    for name in @origozero/zeromind @origozero/zero; do
      if [ "$(npm view "$name@$version" version 2>/dev/null)" = "$version" ]; then
        echo "$name@$version is already published"
        continue
      fi
      npm pkg set name="$name"
      env "npm_config_//registry.npmjs.org/:_authToken=$NODE_AUTH_TOKEN" npm publish --access public --ignore-scripts
    done
    for name in @origozero/zeromind @origozero/zero; do
      for attempt in 1 2 3 4 5 6; do
        published=$(npm view "$name@$version" version 2>/dev/null || true)
        [ "$published" = "$version" ] && break
        sleep 10
      done
      test "$published" = "$version" || { echo "$name@$version is not on the registry"; exit 1; }
      npm view "$name@$version" bin --json
    done' -e "TAG=$tag" -e NODE_AUTH_TOKEN
}

# The matrix makes its own containers (matrix/run-profile.mjs), so it runs
# beside this script rather than inside one, over main's copy of itself.
matrix() {
  fetch main
  cd "$work/src"
  local id ids=("$@")
  if [ ${#ids[@]} -eq 0 ]; then
    mapfile -t ids < <(node -p 'require("./matrix/profiles.json").profiles.map(p => p.id).join("\n")')
  fi
  for id in "${ids[@]}"; do node matrix/run-profile.mjs "$id" --out matrix-results; done
  # The report counts a profile without a result as red, so it reads a whole
  # run; a named profile's verdict is the line its run ends with.
  [ $# -gt 0 ] || node matrix/report.mjs matrix-results
}

case "${1:-}" in
  check) shift; check "$@" ;;
  release) shift; release "$@" ;;
  npm) shift; npm_publish "$@" ;;
  matrix) shift; matrix "$@" ;;
  *) usage ;;
esac
