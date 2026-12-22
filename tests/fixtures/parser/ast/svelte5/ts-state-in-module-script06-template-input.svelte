<script lang="ts">
  let count = $state(0);
</script>
{const state = count > 0 ? 'active' : 'idle'}
<button onclick={() => count++}>{state}</button>
