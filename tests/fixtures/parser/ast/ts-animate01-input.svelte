<script lang="ts">
  import { flip } from "svelte/animate";

  type Item = { id: number };
  function swing(
    _node: Element,
    _rects: { from: DOMRect; to: DOMRect },
    params: { onStart: (item: Item) => void },
  ) {
    params.onStart({ id: 1 });
    return { duration: 100 };
  }
  const list: Item[] = [{ id: 1 }];
</script>

{#each list as item (item.id)}
  <li animate:flip={{ duration: (d) => Math.sqrt(d) * 120 }}>{item.id}</li>
{/each}
{#each list as item (item.id)}
  <li animate:swing={{ onStart: (moved) => moved.id }}>{item.id}</li>
{/each}
