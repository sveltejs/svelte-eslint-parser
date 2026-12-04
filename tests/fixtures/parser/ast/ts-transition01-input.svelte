<script lang="ts">
  import { fade, fly } from "svelte/transition";
  import { cubicOut } from "svelte/easing";

  type Item = { id: number };
  function highlight(
    _node: Element,
    params: { color: string; onEnd: (item: Item) => void },
  ) {
    params.onEnd({ id: 1 });
    return { duration: 100 };
  }
</script>

<div transition:fly={{ y: 20, easing: (t) => cubicOut(t) }}></div>
<div
  in:fade|global={{ easing: (t) => t * t }}
  out:highlight={{ color: "red", onEnd: (item) => item.id }}
></div>
<div transition:missingTransition={{ easing: (t) => t }}></div>
