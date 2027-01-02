---
kiroshi: minor
---

Plugins can add lines to the popup of a thread in the sidebar, and entries to the right-click menu of a link. The lines follow T3 Code's own, are for reading only and never hold the popup up. The entries stand after T3 Code's own for web addresses, pull requests, issues and files of the workspace. Each person turns both off under **Where it shows**. For plugin authors, version `1.5` of the frontend extension contract has the extension points `thread-hover-widget` and `link-menu`, `host.afterRest()` and the ready-made row `hoverRow`.
