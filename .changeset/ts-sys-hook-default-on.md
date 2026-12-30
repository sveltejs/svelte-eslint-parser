---
"svelte-eslint-parser": major
---

feat!: turn on the `ts.sys.readFile` hook by default. It speeds up type-aware lint of `.svelte` files and gives importers the real types of a component. It prints nothing by default. Set `SVELTE_ESLINT_PARSER_EXPERIMENTAL_TS_SYS_HOOK=0` to turn it off, or `=1` to show its warnings. The variable will be removed in v3.
