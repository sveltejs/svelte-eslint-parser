---
"svelte-eslint-parser": patch
---

fix: share the `ts.sys` hook between copies of this package in one process, so a saved or unsaved edit of a component still reaches its importers when a plugin loads another copy
