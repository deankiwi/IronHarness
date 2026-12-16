# Only the docker client, from Docker's official image: no daemon, and nothing to talk to until you
# approve read-only access (request_docker).
FROM docker:29.4-cli AS dockercli

# The sandbox the agent's commands run in. Built once with network access; at run time it has none
# except through your approvals. pi itself runs on your Mac, not in here.
FROM node:24-bookworm-slim

# Everyday tools, so the agent rarely needs to install anything. Anything else it installs itself
# (npm -g, pip --user, uv tool, go/cargo install) lands in /ih/tools, which persists between runs.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
    bash git ripgrep fd-find ca-certificates jq less procps file curl wget nano vim-tiny unzip zip xz-utils bzip2 patch diffutils findutils tree rsync \
    build-essential pkg-config make cmake python3 python3-pip python3-venv python3-dev \
    sqlite3 shellcheck gettext-base libxml2-utils \
    python-is-python3 postgresql-client redis-tools netcat-openbsd bc \
 && ln -s /usr/bin/fdfind /usr/local/bin/fd \
 && rm -rf /var/lib/apt/lists/*

RUN pip install --no-cache-dir --break-system-packages uv

# Clients for read-only access you approve (request_docker, request_kubernetes); they hold no credentials.
COPY --from=dockercli /usr/local/bin/docker /usr/local/bin/docker
ARG TARGETARCH
ARG KUBECTL=v1.36.2
RUN arch="${TARGETARCH:-$(dpkg --print-architecture)}" \
 && curl -fsSLo /usr/local/bin/kubectl "https://dl.k8s.io/release/${KUBECTL}/bin/linux/${arch}/kubectl" \
 && echo "$(curl -fsSL "https://dl.k8s.io/release/${KUBECTL}/bin/linux/${arch}/kubectl.sha256")  /usr/local/bin/kubectl" | sha256sum -c - \
 && chmod 755 /usr/local/bin/kubectl

RUN npm install -g --ignore-scripts --no-audit --no-fund pnpm typescript tsx \
 && npm cache clean --force

COPY gate.js /opt/ih/gate.js
COPY --chmod=755 ih-forward /usr/local/bin/ih-forward

USER node
ENV HOME=/home/node
WORKDIR /tmp
