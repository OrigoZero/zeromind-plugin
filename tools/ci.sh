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
#                                plugins, attach them to its GitHub release with
#                                the manifest that names them (dist.json), move
#                                the Homebrew tap to it, and compare the channels
#   tools/ci.sh tap <vX.Y.Z>     move the Homebrew tap to a release: the formula
#                                written from its dist.json, checked by the tap's
#                                own ci.sh, and landed (the last part of
#                                `release`, to run again when it stopped there)
#   tools/ci.sh channels         compare every install channel with the newest
#                                release; fails when one lags that a release
#                                moves (npm waits for its owner's token, #93: its
#                                lag is stated)
#   tools/ci.sh npm <vX.Y.Z>     publish the tag to npm under both names, with
#                                the token in NODE_AUTH_TOKEN
#   tools/ci.sh matrix [<profile>...]
#                                the platform matrix against the live line
#                                (podman; every profile when none is named)
#
# Each command clones the ref and runs it in a container made for that run: no
# directory of the machine is mounted into it, it is given no GitHub
# credential, and it is removed at the end. `release` and `tap` attach, push and
# merge with this machine's `gh`, outside the container.
set -euo pipefail

REPO=OrigoZero/zeromind-plugin
TAP_REPO=OrigoZero/homebrew-tap
HERE="$(cd "$(dirname "$0")" && pwd)"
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
    node tools/release.mjs manifest "/work/out/zero-cli-$version.tgz" "$version" "$ADDRESS" > /work/out/dist.json
    # The Zero skill listings: the ChatGPT plugin as the ZIP the portal of
    # OpenAI takes, and the xAI catalog entry pinned to the commit of the tag.
    node tools/render-agent-plugins.mjs --check
    (cd dist-publishing/chatgpt-plugin && zip -r -X "/work/out/zero-engine-chatgpt-plugin-$version.zip" plugin.json skills assets)
    node tools/render-agent-plugins.mjs --grok-entry "$(git rev-parse HEAD)" > /work/out/zero-engine-grok-entry.json' \
    -e "TAG=$tag" -e "ADDRESS=https://github.com/$REPO/releases/download/$tag/zero-cli-$version.tgz"
  "$ENGINE" cp "$box:/work/out" "$work/out" >/dev/null
  cd "$work/out"
  ls -l
  local assets=("zero-cli-$version.tgz" zero-cli.tgz dist.json \
    "zero-engine-chatgpt-plugin-$version.zip" zero-engine-grok-entry.json)
  # Only a plain X.Y.Z tag becomes the release releases/latest serves.
  if [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then latest=--latest; else latest=--latest=false; fi
  if gh release view "$tag" -R "$REPO" >/dev/null 2>&1; then
    gh release upload "$tag" -R "$REPO" "${assets[@]}" --clobber
    gh release edit "$tag" -R "$REPO" "$latest"
  else
    gh release create "$tag" -R "$REPO" "${assets[@]}" "$latest" --verify-tag \
      --title "zero CLI $version" \
      --notes "Install with Node 20 or newer: \`npm install -g https://github.com/$REPO/releases/download/$tag/zero-cli-$version.tgz\` (or the newest release: \`npm install -g https://github.com/$REPO/releases/latest/download/zero-cli.tgz\`). With Homebrew: \`brew install origozero/tap/zero\`."
  fi
  [ "$latest" = --latest ] || return 0
  tap "$tag"
  channels
}

# The tap is a repository of its own, whose main is what `brew` reads. The
# formula goes there on a branch, the tap's own checks install it from that
# branch, and it is merged when they pass.
tap() {
  local tag="${1:-}" version branch
  [[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "error: $tag is no vX.Y.Z tag" >&2; exit 2; }
  version="${tag#v}" branch="zero-${tag#v}"
  curl -fsSL --retry 5 -o "$work/dist.json" "https://github.com/$REPO/releases/download/$tag/dist.json"
  rm -rf "$work/tap"
  git clone -q "https://github.com/$TAP_REPO.git" "$work/tap"
  cd "$work/tap"
  # An earlier run's branch is taken up where it stopped.
  if git rev-parse -q --verify "refs/remotes/origin/$branch" >/dev/null; then
    git checkout -q "$branch"
    git merge -q --no-edit origin/main
  else
    git checkout -q -b "$branch"
  fi
  node "$HERE/release.mjs" formula "$work/dist.json" Formula/zero.rb
  git diff --quiet || git commit -qam "zero $version"
  if git diff --quiet origin/main; then
    echo "The tap has zero $version."
    return
  fi
  git -c credential.helper= -c credential.helper='!gh auth git-credential' push -q origin "$branch"
  env -u ZERO_CI_IMAGE ./ci.sh "$branch"
  [ -n "$(gh pr list -R "$TAP_REPO" --head "$branch" --state open --json number --jq '.[].number')" ] ||
    gh pr create -R "$TAP_REPO" --head "$branch" --base main --title "zero $version" \
      --body "The release $tag of https://github.com/$REPO, written from its \`dist.json\` by \`tools/ci.sh release\`, which ran \`./ci.sh $branch\` before landing it."
  gh pr merge "$branch" -R "$TAP_REPO" --squash --delete-branch
}

channels() {
  rm -rf "$work/channels"
  git clone -q --depth 1 "https://github.com/$TAP_REPO.git" "$work/channels"
  node "$HERE/release.mjs" channels "$work/channels/Formula/zero.rb"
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
  tap) shift; tap "$@" ;;
  channels) shift; channels "$@" ;;
  npm) shift; npm_publish "$@" ;;
  matrix) shift; matrix "$@" ;;
  *) usage ;;
esac
