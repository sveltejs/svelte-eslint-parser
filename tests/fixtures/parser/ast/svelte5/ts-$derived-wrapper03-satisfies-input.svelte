<script lang="ts">
  let { title }: { title: string } = $props();
  const row = $derived.deep([title, 5]) satisfies [string, number];
  const item = $derived({ kind: 'new', title }) satisfies { kind: 'new' | 'old'; title: string };
  const upper = $derived(row[0].toUpperCase());
</script>
{upper} {item.kind}
