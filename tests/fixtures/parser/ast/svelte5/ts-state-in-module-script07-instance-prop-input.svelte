<script module lang="ts">
  const derived = $state({ total: 0 });
</script>
<script lang="ts">
  let { state }: { state: number } = $props();
  const total = $derived(derived.total + state);
</script>
{total}
