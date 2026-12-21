<script lang="ts">
  import { fade, fly } from "svelte/transition";
  import { flip } from "svelte/animate";

  type Item = { id: number };
  function tooltip(_node: Element, params: { onShow: (item: Item) => void }) {
    params.onShow({ id: 1 });
  }
  function highlight(
    _node: Element,
    params: { onEnd: (item: Item) => void },
  ) {
    params.onEnd({ id: 1 });
    return { duration: 100 };
  }
  const actions = [tooltip];
  const list: Item[] = [{ id: 1 }];
</script>

{#each list as item (item.id)}
  <li
    use:tooltip={{ onShow: (shown) => console.log(shown.id) }}
    in:fly={{ y: 20, easing: (t) => Math.pow(t, 2) }}
    out:highlight={{ onEnd: (ended) => console.log(ended.id) }}
    animate:flip={{ duration: (d) => Math.sqrt(d) * 120 }}
  >
    {item.id}
  </li>
{/each}
<p transition:fade={{ easing: (t) => t }}></p>
<p use:actions[0]={{ onShow: (shown) => console.log(shown.id) }}></p>
