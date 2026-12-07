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

RUN npm install -g --ignore-scripts --no-audit --no-fund pnpm typescript tsx \
 && npm cache clean --force

COPY gate.js /opt/ih/gate.js
COPY --chmod=755 ih-forward /usr/local/bin/ih-forward

USER node
ENV HOME=/home/node
WORKDIR /tmp
