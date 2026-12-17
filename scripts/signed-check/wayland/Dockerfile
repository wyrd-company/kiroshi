# The signed-check image with a headless Wayland desktop for the capture-sounds trial: the sway
# compositor with its headless backend, the screen-capture portal for wlroots compositors, the GTK
# portal, whose Access backend the desktop portal needs before it offers Screenshot, PipeWire, which
# carries the portal's screen stream, and grim for screenshots. Desktop, its server and the
# image's labels are unchanged.
#
#   docker build -f scripts/signed-check/wayland/Dockerfile --build-arg SIGNED_IMAGE=<signed-check image> \
#     -t <image> scripts/signed-check/wayland
ARG SIGNED_IMAGE
FROM ${SIGNED_IMAGE}
USER root
RUN apt-get update \
  && apt-get install -y --no-install-recommends sway xdg-desktop-portal xdg-desktop-portal-wlr \
    xdg-desktop-portal-gtk pipewire wireplumber grim \
  && rm -rf /var/lib/apt/lists/*
USER t3
WORKDIR /home/t3
