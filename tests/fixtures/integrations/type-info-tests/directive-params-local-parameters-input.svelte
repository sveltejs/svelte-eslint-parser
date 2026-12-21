<script lang="ts">
  import { fade } from "svelte/transition";
  import { flip } from "svelte/animate";

  type Parameters = { duration: number };
  function tooltip(_node: Element, params: { onShow: (id: number) => void }) {
    params.onShow(1);
  }
  const options: Parameters = { duration: 100 };
  const list = [1, 2, 3];
</script>

{#each list as item (item)}
  <li
    use:tooltip={{ onShow: (id) => console.log(id.toFixed(0)) }}
    animate:flip={{ ...options, easing: (t) => Math.pow(t, 2) }}
  >
    {item}
  </li>
{/each}
<p transition:fade={{ ...options, easing: (t) => Math.pow(t, 2) }}></p>
