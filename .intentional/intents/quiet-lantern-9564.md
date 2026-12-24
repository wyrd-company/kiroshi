---
kiroshi-feature: major
---

Remove the enrollCodeFile option from the Kiroshi Dev Container Feature. Agents request enrollment automatically and wait for owner approval on the Controller. Remove enrollCodeFile from devcontainer.json before rebuilding; containers built with an earlier Feature that still wrote agent.enroll-code into /etc/kiroshi/config.yml will fail startup if updated to Kiroshi 0.3.0 via kiroshi-update until rebuilt without enrollCodeFile.
