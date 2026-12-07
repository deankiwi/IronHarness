# The agent's container image. Built once with network access; at run time the container has none.
FROM node:24-bookworm-slim

# Everyday tools, so the agent rarely needs to install anything. Anything else it installs itself
# (npm -g, pip --user, uv tool, go/cargo install) lands in /ih/tools, which persists between runs.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
    bash git ripgrep fd-find ca-certificates jq less procps file curl wget nano vim-tiny unzip zip xz-utils bzip2 patch diffutils findutils tree rsync \
    build-essential pkg-config make cmake python3 python3-pip python3-venv python3-dev \
    sqlite3 shellcheck gettext-base libxml2-utils \
 && ln -s /usr/bin/fdfind /usr/local/bin/fd \
 && rm -rf /var/lib/apt/lists/*

RUN pip install --no-cache-dir --break-system-packages uv

# Common JS tooling, installed globally in the image.
RUN npm install -g --ignore-scripts --no-audit --no-fund pnpm typescript tsx \
 && npm cache clean --force

# pi, the coding agent. No install scripts run.
ARG PI_VERSION=latest
RUN npm install -g --ignore-scripts --no-audit --no-fund @earendil-works/pi-coding-agent@${PI_VERSION} \
 && npm cache clean --force

COPY gate.js /opt/ih/gate.js
COPY ih-voice.ts /opt/ih/extensions/ih-voice.ts

USER node
ENV HOME=/home/node
WORKDIR /workspace
CMD ["pi"]
