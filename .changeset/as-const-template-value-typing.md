---
"svelte-eslint-parser": patch
---

fix: type callbacks in a directive or attribute value with `as const`, such as `transition:fade={{ easing: (t) => t } as const}`, the same way as without `as const`, instead of implicit `any`
