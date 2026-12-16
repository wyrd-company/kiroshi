# Disposable host for observing stock T3 Code Desktop v0.1.16 during a signed frontend outage.
# prepare.sh verifies the installer before this build copies it in.
FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive TZ=UTC LANG=C.UTF-8
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl git jq procps iproute2 python3 libatomic1 \
      xvfb openbox xdotool x11-utils imagemagick dbus-x11 \
      fonts-dejavu fonts-noto-core fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/*
COPY T3-Code-0.1.16-amd64.deb /opt/installer/
RUN apt-get update && apt-get install -y /opt/installer/T3-Code-0.1.16-amd64.deb \
    && rm -rf /var/lib/apt/lists/*
RUN userdel -r ubuntu 2>/dev/null || true; useradd -m -u 1000 -s /bin/bash tester
ARG VP_VERSION=1.9.0
COPY vp-install.sh /opt/installer/
USER tester
WORKDIR /home/tester
RUN VP_VERSION=$VP_VERSION VP_NODE_MANAGER=yes bash /opt/installer/vp-install.sh
ENV PATH=/home/tester/.local/share/vite-plus/bin:$PATH
