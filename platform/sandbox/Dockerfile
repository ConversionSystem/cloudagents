# The sandbox image: one container per account, running Core in container mode (core/docs/storage.md#containers).
# The VPS service (gui/apps/vps) starts it with `sleep infinity`; the platform then writes /etc/cloudroom/core.env and
# runs sandbox-start.sh, which keeps Core running.
#
# Build from the repository root:
#   docker build -f platform/sandbox/Dockerfile -t cloudagents/sandbox:latest .
#
# Behind a proxy that inspects TLS, also pass its certificate; it is used for the build only and is not kept:
#   docker build --network host --secret id=extra_ca,src=/path/to/ca.crt --build-arg https_proxy=... ...

FROM rust:1-bookworm AS core
WORKDIR /src/core
COPY core/Cargo.toml core/Cargo.lock core/build.rs ./
COPY core/src ./src
RUN --mount=type=secret,id=extra_ca,required=false \
    if [ -f /run/secrets/extra_ca ]; then export CARGO_HTTP_CAINFO=/run/secrets/extra_ca SSL_CERT_FILE=/run/secrets/extra_ca; fi; \
    cargo build --locked --release

# Everything but Core and the agent CLIs. Ubuntu 24.04 is the system Core's setup guide supports.
FROM ubuntu:24.04 AS base
ARG DEBIAN_FRONTEND=noninteractive
# With the build-only certificate, packages come over HTTPS for this step alone (such proxies often pass nothing
# else); the image's own package sources are left as Ubuntu ships them. apt downloads as its own account, which
# must be able to read the certificate.
RUN --mount=type=secret,id=extra_ca,required=false,mode=0444 \
    sources=/etc/apt/sources.list.d/ubuntu.sources; cp "$sources" /tmp/ubuntu.sources; \
    if [ -f /run/secrets/extra_ca ]; then \
      sed -i 's|http://|https://|g' "$sources"; \
      echo 'Acquire::https::CAInfo "/run/secrets/extra_ca";' > /etc/apt/apt.conf.d/99-build-ca; \
    fi; \
    apt-get update \
 && apt-get install -y --no-install-recommends \
      build-essential ca-certificates curl git jq less openssh-client procps python3 ripgrep sudo unzip util-linux xz-utils \
 && rm -rf /var/lib/apt/lists/* /etc/apt/apt.conf.d/99-build-ca \
 && mv /tmp/ubuntu.sources "$sources"

# Node.js 24, system-wide, as Core's guide asks: the agent CLIs and Command Guard run on it.
COPY --from=node:24-slim /usr/local/bin/node /usr/local/bin/node
COPY --from=node:24-slim /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

# Container mode: agents have sudo, so the container is the security boundary and Core runs as the agent account.
# `cloudroom` is a second name for that account, which sandbox-start.sh expects. The disk policy stays root's, where
# no agent can change it without sudo.
RUN useradd --create-home --user-group --shell /bin/bash cloudroom-agent \
 && uid=$(id -u cloudroom-agent) gid=$(id -g cloudroom-agent) \
 && groupadd --non-unique --gid "$gid" cloudroom \
 && useradd --non-unique --uid "$uid" --gid "$gid" --no-create-home --home-dir /home/cloudroom-agent --shell /usr/sbin/nologin cloudroom \
 && echo 'cloudroom-agent ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/cloudroom-agent \
 && chmod 0440 /etc/sudoers.d/cloudroom-agent \
 && chmod 0700 /home/cloudroom-agent \
 && install -d -m 0700 -o cloudroom-agent -g cloudroom-agent \
      /code /var/lib/cloudroom /var/lib/cloudroom/history /var/cache/cloudroom-agent /home/cloudroom-agent/.claude \
 && install -d -m 0755 /etc/cloudroom /usr/local/lib/cloudroom \
 && printf '{"agent_uid":%s,"agent_gid":%s,"cache_dir":"/var/cache/cloudroom-agent","cgroup_root":null,"agent_sudo":true}' "$uid" "$gid" \
      > /etc/cloudroom/storage.json \
 && chmod 0644 /etc/cloudroom/storage.json \
 && printf 'CLOUDROOM_HARNESS=claude-code\n' > /etc/cloudroom/image.env
COPY --chmod=0755 core/install/sandbox-start.sh /usr/local/lib/cloudroom/sandbox-start.sh
RUN ln -s /usr/local/lib/cloudroom/cloudroom /usr/local/bin/cloudroom \
 && ln -s /usr/local/lib/cloudroom/cloudroom /usr/local/bin/room-cli
# The VPS service's command; Core is started afterwards, by the platform.
CMD ["sleep", "infinity"]

FROM base AS sandbox
COPY --from=core --chmod=0755 /src/core/target/release/cloudroom /usr/local/lib/cloudroom/cloudroom
# Claude Code is the agent each account signs in to from the app. Pin a version you have tested with this Core:
# newer agent CLIs may change their protocols.
ARG CLAUDE_CODE_VERSION=latest
RUN --mount=type=secret,id=extra_ca,required=false \
    if [ -f /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi; \
    npm install --global --prefix /usr/local "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
 && npm cache clean --force
