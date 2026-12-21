---
"svelte-eslint-parser": patch
---

fix: parse a `$derived()` call without arguments, and keep the AST and types right when a `$derived(...)` contains two or more others
