<script lang="ts">
  import { fade, fly } from "svelte/transition"; // fade: (node: Element, { delay, duration, easing }?: FadeParams | undefined) => TransitionConfig, fade: (node: Element, { delay, duration, easing }?: FadeParams | undefined) => TransitionConfig, fly: (node: Element, { delay, duration, easing, x, y, opacity }?: FlyParams | undefined) => TransitionConfig, fly: (node: Element, { delay, duration, easing, x, y, opacity }?: FlyParams | undefined) => TransitionConfig
  import { cubicOut } from "svelte/easing"; // cubicOut: (t: number) => number, cubicOut: (t: number) => number

  type Item = { id: number }; // Item: Item, id: number
  function highlight( // highlight: (_node: Element, params: { color: string; onEnd: (item: Item) => void; }) => { duration: number; }
    _node: Element, // _node: Element
    params: { color: string; onEnd: (item: Item) => void }, // params: { color: string; onEnd: (item: Item) => void; }
  ) {
    params.onEnd({ id: 1 }); // params.onEnd({ id: 1 }): void
    return { duration: 100 }; // duration: number
  }
</script>

<div transition:fly={{ y: 20, easing: (t) => cubicOut(t) }}></div> <!-- fly: (node: Element, { delay, duration, easing, x, y, opacity }?: FlyParams | undefined) => TransitionConfig, y: number, easing: (t: number) => number, t: number, cubicOut(t): number -->
<div
  in:fade|global={{ easing: (t) => t * t }} <!-- fade: (node: Element, { delay, duration, easing }?: FadeParams | undefined) => TransitionConfig, easing: (t: number) => number, t: number, t: number, t: number -->
  out:highlight={{ color: "red", onEnd: (item) => item.id }} <!-- highlight: (_node: Element, params: { color: string; onEnd: (item: Item) => void; }) => { duration: number; }, color: string, onEnd: (item: Item) => number, item: Item, item.id: number -->
></div>
<div transition:missingTransition={{ easing: (t) => t }}></div> <!-- missingTransition: any, easing: (t: any) => any, t: any, t: any -->
