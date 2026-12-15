# The platform's egress: an HTTP proxy that logs every host, refuses what the
# profile's allowlist does not name, and opens TLS with its own authority when
# the profile intercepts.
FROM docker.io/library/node:24-trixie-slim
RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends openssl >/dev/null && rm -rf /var/lib/apt/lists/*
COPY proxy.mjs /proxy.mjs
EXPOSE 3128
CMD ["node", "/proxy.mjs"]
