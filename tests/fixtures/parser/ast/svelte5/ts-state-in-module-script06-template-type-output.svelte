<script lang="ts">
  let count = $state(0); // count: number, $state(0): 0
</script>
{const state = count > 0 ? 'active' : 'idle'} <!-- state: "active" | "idle", count: number -->
<button onclick={() => count++}>{state}</button> <!-- count: number, state: "active" | "idle" -->
