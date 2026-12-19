---
"svelte-eslint-parser": patch
---

fix: patch the TypeScript that typescript-eslint uses when the `ts.sys` hook is installed, not only the newest one the linter, the cwd or this package reach, so `.ts` files linted before the first `.svelte` file see real component types
