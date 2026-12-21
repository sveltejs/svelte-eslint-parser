<script lang="ts">
  import { fade } from "svelte/transition";

  function tooltip(_node: Element, params: { onShow: (id: number) => void }) {
    params.onShow(1);
  }
</script>

<p
  use:tooltip={{ onShow: (id) => console.log(id.toFixed(0)) } as const}
  transition:fade={{ easing: (t) => Math.pow(t, 2) } as const}
></p>
