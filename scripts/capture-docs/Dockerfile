# Unmodified T3 Code Desktop on its own virtual display, with Node.js for the stage. For capture.mjs and connect-server.mjs.
FROM ubuntu:24.04@sha256:562111b88caa79c71391c0c4d3c2114a7d5c35915c20561fd893cb1e07929e6b
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl dbus-x11 fonts-dejavu-core git gnome-keyring libasound2t64 libatomic1 libgbm1 libgtk-3-0t64 libnotify4 libnss3 libsecret-1-0 libxss1 libxtst6 openbox procps xauth xdg-utils xdotool xvfb && rm -rf /var/lib/apt/lists/*
ARG DESKTOP_URL
ARG DESKTOP_SHA256
RUN curl -fsSL "$DESKTOP_URL" -o /tmp/desktop.AppImage && echo "$DESKTOP_SHA256  /tmp/desktop.AppImage" | sha256sum -c --strict && chmod +x /tmp/desktop.AppImage && cd /opt && /tmp/desktop.AppImage --appimage-extract >/dev/null && mv squashfs-root t3code-desktop && rm /tmp/desktop.AppImage
COPY --chmod=0755 start-display.sh /start-display.sh
RUN useradd --create-home --shell /bin/bash t3
COPY --from=node:26.15.1-bookworm-slim /usr/local/bin/node /usr/local/bin/node
USER t3
WORKDIR /home/t3
CMD ["/start-display.sh"]
