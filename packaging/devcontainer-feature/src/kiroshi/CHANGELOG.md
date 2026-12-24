# Changelog

## 0.2.3

### Fixes

- Install and update Kiroshi in a container whose own Node.js has no working npm, by using a private Node.js instead of failing.
- The Feature now has its own version and changelog, separate from Kiroshi's. A new Kiroshi release no longer changes the Feature's version; the Feature still installs the latest Kiroshi unless you set `version`.
