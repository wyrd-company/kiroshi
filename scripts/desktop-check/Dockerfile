# Unmodified T3 Code Desktop and server on a virtual display, for live checks of a stock
# reference build. Build it from the directory `stock-reference.mjs desktop` wrote, after that
# command verified both downloads, passing the digests and version it verified. The build stops
# if either file differs, and labels the image with what it installed. Each container starts
# with a fresh profile.
#
#   docker build -f scripts/desktop-check/Dockerfile \
#     --build-arg RELEASE_VERSION=0.1.16 \
#     --build-arg DESKTOP_ASSET=T3-Code-x86_64.AppImage --build-arg DESKTOP_SHA256=<sha256> \
#     --build-arg SERVER_ASSET=t3-0.1.16-linux-x64.tar.gz --build-arg SERVER_SHA256=<sha256> \
#     -t <image> <downloads dir>
FROM ubuntu:24.04@sha256:562111b88caa79c71391c0c4d3c2114a7d5c35915c20561fd893cb1e07929e6b

ARG RELEASE_VERSION
ARG DESKTOP_ASSET
ARG DESKTOP_SHA256
ARG SERVER_ASSET
ARG SERVER_SHA256
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates curl dbus-x11 fonts-dejavu-core git gnome-keyring imagemagick libasound2t64 \
    libgbm1 libgtk-3-0t64 libnotify4 libnss3 libsecret-1-0 libxss1 libxtst6 openbox procps socat \
    xauth xdg-utils xdotool xvfb \
  && rm -rf /var/lib/apt/lists/*

COPY --chmod=0755 ${DESKTOP_ASSET} /tmp/release/desktop.AppImage
COPY ${SERVER_ASSET} /tmp/release/server.tar.gz
RUN test -n "${RELEASE_VERSION}" && test -n "${DESKTOP_SHA256}" && test -n "${SERVER_SHA256}" \
  && printf '%s  %s\n' "${DESKTOP_SHA256}" /tmp/release/desktop.AppImage "${SERVER_SHA256}" /tmp/release/server.tar.gz \
    | sha256sum --check --strict \
  && cd /opt && /tmp/release/desktop.AppImage --appimage-extract >/dev/null \
  && mv squashfs-root t3code-desktop \
  && mkdir /opt/t3-server \
  && tar -xzf /tmp/release/server.tar.gz -C /opt/t3-server --strip-components=1 \
  && rm -rf /tmp/release \
  && test "$(/opt/t3-server/t3 --version)" = "t3 v${RELEASE_VERSION}"

LABEL org.opencontainers.image.title="T3 Code Desktop ${RELEASE_VERSION} check" \
  dev.kiroshi.release.version="${RELEASE_VERSION}" \
  dev.kiroshi.desktop.asset="${DESKTOP_ASSET}" dev.kiroshi.desktop.sha256="${DESKTOP_SHA256}" \
  dev.kiroshi.server.asset="${SERVER_ASSET}" dev.kiroshi.server.sha256="${SERVER_SHA256}"

RUN useradd --create-home --shell /bin/bash t3
USER t3
WORKDIR /home/t3
