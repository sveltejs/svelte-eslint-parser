---
"svelte-eslint-parser": minor
---

Type Svelte 5 event attributes on `<svelte:window>`, `<svelte:document>`, `<svelte:body>` and `<svelte:boundary>` (such as `onerror={(error, reset) => …}`) from `svelte/elements`, and look an event attribute on an element up under its own name, so capture handlers such as `onclickcapture` and a custom element's `onmy-event` get their declared types.
