---
kiroshi: minor
kiroshi-docs: minor
---

Open a plugin's page from T3 Code's own row of icons, and filter and group threads by what plugins say about them in T3 Code's own filter menu. The text entries for pages and the **Thread fields** block are gone. A page's icon is marked while it is open, and pressing it again returns to your last thread; pages that do not fit are in one menu. In the filter menu, each field has a section like the one for environments, one section groups by any of them, and you choose which one shows on each thread. A field filter applies together with a project filter, the counts of the shelves follow it, a chip below the search clears it, and your choices are kept. Filtering a number, and by a condition such as "contains", is gone. For plugin authors, version `1.3` of the frontend extension contract adds the `icon` of a `sidebar-page`, the `icon`, `singular` and `plural` of a `thread-field`, and `sink.setChoices` to change a field's choices while the window is open. A definition that declares `1.3` has to give them. Plugins written for an earlier version work as they are, with a general icon.
