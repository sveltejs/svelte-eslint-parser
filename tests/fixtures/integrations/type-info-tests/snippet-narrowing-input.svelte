<script lang="ts">
  import type { Component, Snippet } from "svelte";

  type Entry = { kind: "file"; size: number } | { kind: "dir"; names: string[] };

  let { entry, Card }: { entry: Entry; Card: Component<{ header: Snippet; children?: Snippet }> } =
    $props();
</script>

{#snippet details(target: Entry)}
  {#if target.kind === "file"}
    {#snippet size()}
      {target.size.toFixed(1)}
    {/snippet}
    {@render size()}
  {:else}
    {@render names(1)}
    {#snippet names(depth: number)}
      {target.names.join(",")}
      {#if depth > 0}
        {@render names(depth - 1)}
      {/if}
    {/snippet}
  {/if}
{/snippet}

{@render details(entry)}

{#if entry.kind === "file"}
  <Card>
    {#snippet header()}
      {#snippet inner()}{entry.size.toFixed(1)}{/snippet}
      {@render inner()}
    {/snippet}
  </Card>
  <Card>
    {#snippet header()}{entry.size.toFixed(2)}{/snippet}
  </Card>
{/if}
