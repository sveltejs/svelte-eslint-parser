---
"svelte-eslint-parser": patch
---

fix: parse a `use:` directive whose name has a computed member, such as `use:actions[0].tooltip={text}`, and type `use:` parameters even when the component declares its own `Parameters` type
