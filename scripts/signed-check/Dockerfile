# The Desktop check image from scripts/desktop-check/Dockerfile, built from the verified downloads,
# with the NSS tools that let a disposable profile trust the synthetic certificate authority of a
# private HTTPS service, libatomic, which the Node.js runtime for the stock Replay agent needs, and
# the operating system's speech and sound services a Linux desktop provides: speech-dispatcher with
# the espeak-ng voices, and PulseAudio, whose null sink stands in for speakers and whose monitor
# stands in for a microphone fed with synthetic speech. Desktop, its server and the image's labels
# are unchanged.
#
#   docker build -f scripts/signed-check/Dockerfile --build-arg DESKTOP_IMAGE=<desktop-check image> \
#     -t <image> scripts/signed-check
ARG DESKTOP_IMAGE
FROM ${DESKTOP_IMAGE}
USER root
RUN apt-get update \
  && apt-get install -y --no-install-recommends libatomic1 libnss3-tools \
    espeak-ng pulseaudio pulseaudio-utils speech-dispatcher speech-dispatcher-espeak-ng \
  && rm -rf /var/lib/apt/lists/*
USER t3
WORKDIR /home/t3
