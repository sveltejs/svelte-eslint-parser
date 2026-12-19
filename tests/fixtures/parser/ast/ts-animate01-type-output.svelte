<script lang="ts">
  import { flip } from "svelte/animate"; // flip: (node: Element, { from, to }: { from: DOMRect; to: DOMRect; }, params?: FlipParams | undefined) => AnimationConfig, flip: (node: Element, { from, to }: { from: DOMRect; to: DOMRect; }, params?: FlipParams | undefined) => AnimationConfig

  type Item = { id: number }; // Item: Item, id: number
  function swing( // swing: (_node: Element, _rects: { from: DOMRect; to: DOMRect; }, params: { onStart: (item: Item) => void; }) => { duration: number; }
    _node: Element, // _node: Element
    _rects: { from: DOMRect; to: DOMRect }, // _rects: { from: DOMRect; to: DOMRect; }
    params: { onStart: (item: Item) => void }, // params: { onStart: (item: Item) => void; }
  ) {
    params.onStart({ id: 1 }); // params.onStart({ id: 1 }): void
    return { duration: 100 }; // duration: number
  }
  const list: Item[] = [{ id: 1 }]; // list: Item[], id: number
</script>

{#each list as item (item.id)} <!-- list: Item[], item: Item, item.id: number -->
  <li animate:flip={{ duration: (d) => Math.sqrt(d) * 120 }}>{item.id}</li> <!-- flip: (node: Element, { from, to }: { from: DOMRect; to: DOMRect; }, params?: FlipParams | undefined) => AnimationConfig, duration: (d: number) => number, d: number, Math.sqrt(d): number, item.id: number -->
{/each}
{#each list as item (item.id)} <!-- list: Item[], item: Item, item.id: number -->
  <li animate:swing={{ onStart: (moved) => moved.id }}>{item.id}</li> <!-- swing: (_node: Element, _rects: { from: DOMRect; to: DOMRect; }, params: { onStart: (item: Item) => void; }) => { duration: number; }, onStart: (moved: Item) => number, moved: Item, moved.id: number, item.id: number -->
{/each}
