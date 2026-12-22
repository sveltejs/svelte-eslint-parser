<script module lang="ts">
  const derived = $state({ total: 0 }); // derived: { total: number; }, $state({ total: 0 }): { total: number; }
</script>
<script lang="ts">
  let { state }: { state: number } = $props(); // state: number, state: number, state: number, $props(): { state: number; }
  const total = $derived(derived.total + state); // total: number, $derived(derived.total + state): number
</script>
{total} <!-- total: number -->
