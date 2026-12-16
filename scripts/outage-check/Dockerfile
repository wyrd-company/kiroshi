# Runs the unmodified T3 Code server for the outage check. Build it from the folder that holds the
# server archive `stock-reference.mjs desktop` verified, passing its name and digest; the build stops
# if the archive differs. The check mounts the Kiroshi build's upstream checkout, for the stock
# Replay agent, and this folder's start script, read-only.
FROM node:26-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5
ARG SERVER_ASSET
ARG SERVER_SHA256
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*
COPY ${SERVER_ASSET} /tmp/server.tar.gz
RUN test -n "${SERVER_SHA256}" \
  && printf '%s  %s\n' "${SERVER_SHA256}" /tmp/server.tar.gz | sha256sum --check --strict \
  && mkdir /opt/t3 && tar -xzf /tmp/server.tar.gz -C /opt/t3 --strip-components=1 && rm /tmp/server.tar.gz
# The libraries T3's server browser reports missing on this base image, and T3's browser setup
# for its fonts. The setup ends by loading an AppArmor profile, which a container cannot do; a
# stub parser lets the rest of it run.
RUN apt-get update \
  && apt-get install -y --no-install-recommends libglib2.0-0t64 libnspr4 libnss3 libatk1.0-0t64 \
    libatk-bridge2.0-0t64 libdbus-1-3 libx11-6 libxcomposite1 libxdamage1 libxext6 libxfixes3 \
    libxrandr2 libgbm1 libxcb1 libxkbcommon0 libasound2t64 libatspi2.0-0t64 \
  && mkdir -p /etc/apparmor.d /tmp/browser-setup \
  && printf '#!/bin/sh\nexit 0\n' > /usr/local/sbin/apparmor_parser && chmod +x /usr/local/sbin/apparmor_parser \
  && DEBIAN_FRONTEND=noninteractive /opt/t3/t3 browser setup --base-dir /tmp/browser-setup \
  && rm -rf /tmp/browser-setup /var/lib/apt/lists/*
LABEL dev.kiroshi.server.asset="${SERVER_ASSET}" dev.kiroshi.server.sha256="${SERVER_SHA256}"
USER node
WORKDIR /home/node
