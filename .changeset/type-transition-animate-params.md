---
"svelte-eslint-parser": minor
---

feat: type the parameters of `transition:`, `in:`, `out:` and `animate:` (such as `animate:flip={{ duration: (d) => Math.sqrt(d) * 120 }}`) from the function's signature, as `use:` already does, instead of implicit `any`
