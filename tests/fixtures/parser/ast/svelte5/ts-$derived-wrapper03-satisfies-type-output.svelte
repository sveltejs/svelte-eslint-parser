<script lang="ts">
  let { title }: { title: string } = $props(); // title: string, title: string, title: string, $props(): { title: string; }
  const row = $derived.deep([title, 5]) satisfies [string, number]; // row: [string, number], $derived.deep([title, 5]): [string, number]
  const item = $derived({ kind: 'new', title }) satisfies { kind: 'new' | 'old'; title: string }; // item: { kind: "new"; title: string; }, $derived({ kind: 'new', title }): { kind: "new"; title: string; }, kind: "new" | "old", title: string
  const upper = $derived(row[0].toUpperCase()); // upper: string, $derived(row[0].toUpperCase()): string
</script>
{upper} {item.kind} <!-- upper: string, item.kind: "new" -->
