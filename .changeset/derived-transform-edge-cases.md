---
"svelte-eslint-parser": patch
---

fix: keep the AST, scopes and types right for more `$derived(...)` arguments: none, `await`, `super`, `arguments`, JSDoc casts, callbacks typed by `$derived<T>(...)` or the variable, and nested `$derived(...)`. Also treat a name such as `$derived` or `$state` as a store when the component declares a store with that name
