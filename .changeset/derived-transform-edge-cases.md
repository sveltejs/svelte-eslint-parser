---
"svelte-eslint-parser": patch
---

fix: keep the AST, scopes and types right for more `$derived(...)` arguments: none, `await`, `super`, `arguments`, JSDoc casts, nested `$derived(...)`, and `$derived<T>(...)`. Also treat `$derived` and other rune names as stores when the component declares a store with that name
