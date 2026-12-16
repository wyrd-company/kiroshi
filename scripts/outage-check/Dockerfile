# Runs the unmodified T3 Code server for the outage check. The check mounts the verified server
# release and the Kiroshi build's upstream checkout, for the stock Replay agent, read-only.
FROM node:26-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*
USER node
WORKDIR /home/node
