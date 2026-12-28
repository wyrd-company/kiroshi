---
kiroshi: major
kiroshi-docs: major
---

Refuse a version of an installed plugin that comes from somewhere else than the plugin did, also under **Advanced**. A package on npm could replace a plugin of the same name that you had installed from a folder or another registry, although somebody else may own that name there. Kiroshi names both places. A package that a registry gives under another name than the package has itself is refused as well. To change where a plugin comes from, for example from a folder to npm once it is published, remove the plugin and add it again. Then set again what you required, locked and set for owners, and where it runs. What people set, allowed and saved comes back.
