---
"svelte-eslint-parser": patch
---

fix: type the events of an imported component without `$$Events` as `CustomEvent<any>` under the `ts.sys` hook, as svelte2tsx does, so an `on:` handler does not get an `any` event
