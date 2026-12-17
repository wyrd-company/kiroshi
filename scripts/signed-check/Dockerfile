# The Desktop check image from scripts/desktop-check/Dockerfile, built from the verified downloads,
# with the NSS tools that let a disposable profile trust the synthetic certificate authority of a
# private HTTPS service, and libatomic, which the Node.js runtime for the stock Replay agent needs.
# Desktop, its server and the image's labels are unchanged.
#
#   docker build -f scripts/signed-check/Dockerfile --build-arg DESKTOP_IMAGE=<desktop-check image> \
#     -t <image> scripts/signed-check
ARG DESKTOP_IMAGE
FROM ${DESKTOP_IMAGE}
USER root
RUN apt-get update \
  && apt-get install -y --no-install-recommends libatomic1 libnss3-tools \
  && rm -rf /var/lib/apt/lists/*
USER t3
WORKDIR /home/t3
