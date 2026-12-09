---
"svelte-eslint-parser": minor
---

Give a generic component a generic call signature, as svelte2tsx does, so `typeof Foo<Row>` names an instance (for example in `ComponentProps<typeof Foo<Row>>` or `ReturnType<typeof Foo<Row>>`).
