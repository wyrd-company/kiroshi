# Unmodified T3 Code Desktop and server on a virtual display, for live checks of a stock
# reference build. Build it from the directory `stock-reference.mjs desktop` wrote, after that
# command verified both downloads. Each container starts with a fresh profile.
#
#   docker build -f scripts/desktop-check/Dockerfile \
#     --build-arg DESKTOP_ASSET=T3-Code-x86_64.AppImage \
#     --build-arg SERVER_ASSET=t3-0.1.16-linux-x64.tar.gz -t <image> <downloads dir>
FROM ubuntu:24.04@sha256:562111b88caa79c71391c0c4d3c2114a7d5c35915c20561fd893cb1e07929e6b

ARG DESKTOP_ASSET
ARG SERVER_ASSET
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates curl dbus-x11 fonts-dejavu-core git gnome-keyring imagemagick libasound2t64 \
    libgbm1 libgtk-3-0t64 libnotify4 libnss3 libsecret-1-0 libxss1 libxtst6 openbox procps socat \
    xauth xdg-utils xdotool xvfb \
  && rm -rf /var/lib/apt/lists/*

COPY --chmod=0755 ${DESKTOP_ASSET} /tmp/release/desktop.AppImage
COPY ${SERVER_ASSET} /tmp/release/server.tar.gz
RUN cd /opt && /tmp/release/desktop.AppImage --appimage-extract >/dev/null \
  && mv squashfs-root t3code-desktop \
  && mkdir /opt/t3-server \
  && tar -xzf /tmp/release/server.tar.gz -C /opt/t3-server --strip-components=1 \
  && rm -rf /tmp/release

RUN useradd --create-home --shell /bin/bash t3
USER t3
WORKDIR /home/t3
