# Changelog

## 0.3.1

### Fixes

- Use a supported Node.js version by default.

## 0.3.0

### Breaking

- Remove the enrollCodeFile option from the Kiroshi Dev Container Feature. Agents request enrollment automatically and wait for owner approval on the Controller. Remove enrollCodeFile from devcontainer.json before rebuilding; containers built with an earlier Feature that still wrote agent.enroll-code into /etc/kiroshi/config.yml will fail startup if updated to Kiroshi 0.3.0 via kiroshi-update until rebuilt without enrollCodeFile.

## 0.2.3

### Fixes

- Install and update Kiroshi in a container whose own Node.js has no working npm, by using a private Node.js instead of failing.
- The Feature now has its own version and changelog, separate from Kiroshi's. A new Kiroshi release no longer changes the Feature's version; the Feature still installs the latest Kiroshi unless you set `version`.
