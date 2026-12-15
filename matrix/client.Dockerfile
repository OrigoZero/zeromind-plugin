# A platform's machine: a base image, Node 24, the user the agent runs as, and
# the packages that platform's image carries. Nothing of Zero is installed.
ARG NODE_IMAGE=docker.io/library/node:24-trixie-slim
ARG BASE=docker.io/library/debian:13
FROM ${NODE_IMAGE} AS node
FROM ${BASE}
ARG USER_MODE=nonroot
ARG PACKAGES=""
RUN apt-get update -qq \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends ca-certificates curl procps ${PACKAGES} $([ "$USER_MODE" = sudo ] && echo sudo) >/dev/null \
 && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && useradd -m -s /bin/bash agent \
 && if [ "$USER_MODE" = sudo ]; then echo 'agent ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/agent && chmod 0440 /etc/sudoers.d/agent; fi \
 && mkdir -p /workspace /report && chown agent:agent /workspace /report
WORKDIR /workspace
