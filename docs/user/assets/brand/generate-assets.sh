#!/usr/bin/env bash
# Regenerate every PNG and ICO in this folder from its SVG source.
# Requires: agent-svgtools, ImageMagick 7 (magick).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

for tool in agent-svgtools magick; do
  command -v "$tool" >/dev/null || { echo "missing required tool: $tool" >&2; exit 1; }
done

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# render <source.svg> <output.png> <width> <height>
render() {
  agent-svgtools render "$1" "$2" --width "$3" --height "$4" >/dev/null
  echo "$2 (${3}x${4}) from $1"
}

# Browser tab icons: rounded badge, small-size cut of the mark.
render favicon.svg favicon-16.png 16 16
render favicon.svg favicon-32.png 32 32
render favicon.svg "$tmp/favicon-48.png" 48 48
magick favicon-16.png favicon-32.png "$tmp/favicon-48.png" favicon.ico
echo "favicon.ico (16, 32, 48) from favicon.svg"

# Home-screen and app icons: full-bleed square, because the platform applies its own corner mask.
render mark-dark.svg apple-touch-icon.png 180 180
render mark-dark.svg icon-192.png 192 192
render mark-dark.svg icon-512.png 512 512

# Social card.
render social-image.svg social-image.png 1200 630
