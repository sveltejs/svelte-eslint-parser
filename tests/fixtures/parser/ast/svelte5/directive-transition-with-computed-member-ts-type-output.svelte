<script lang="ts">
	import { fade } from 'svelte/transition'; // fade: (node: Element, { delay, duration, easing }?: FadeParams | undefined) => TransitionConfig, fade: (node: Element, { delay, duration, easing }?: FadeParams | undefined) => TransitionConfig
	import { flip } from 'svelte/animate'; // flip: (node: Element, { from, to }: { from: DOMRect; to: DOMRect; }, params?: FlipParams | undefined) => AnimationConfig, flip: (node: Element, { from, to }: { from: DOMRect; to: DOMRect; }, params?: FlipParams | undefined) => AnimationConfig
	function tooltip(node: HTMLElement, text: string) { // tooltip: (node: HTMLElement, text: string) => void, node: HTMLElement, text: string
		node.title = text; // node.title: string, text: string
	}
	const transitions = [{ fade }]; // transitions: { fade: (node: Element, { delay, duration, easing }?: FadeParams | undefined) => TransitionConfig; }[], fade: (node: Element, { delay, duration, easing }?: FadeParams | undefined) => TransitionConfig, fade: (node: Element, { delay, duration, easing }?: FadeParams | undefined) => TransitionConfig
	const animations = [{ flip }]; // animations: { flip: (node: Element, { from, to }: { from: DOMRect; to: DOMRect; }, params?: FlipParams | undefined) => AnimationConfig; }[], flip: (node: Element, { from, to }: { from: DOMRect; to: DOMRect; }, params?: FlipParams | undefined) => AnimationConfig, flip: (node: Element, { from, to }: { from: DOMRect; to: DOMRect; }, params?: FlipParams | undefined) => AnimationConfig
	const actions = [{ tooltip }]; // actions: { tooltip: (node: HTMLElement, text: string) => void; }[], tooltip: (node: HTMLElement, text: string) => void, tooltip: (node: HTMLElement, text: string) => void
	const fades = [fade]; // fades: ((node: Element, { delay, duration, easing }?: FadeParams | undefined) => TransitionConfig)[], fade: (node: Element, { delay, duration, easing }?: FadeParams | undefined) => TransitionConfig
	const flips = [flip]; // flips: ((node: Element, { from, to }: { from: DOMRect; to: DOMRect; }, params?: FlipParams | undefined) => AnimationConfig)[], flip: (node: Element, { from, to }: { from: DOMRect; to: DOMRect; }, params?: FlipParams | undefined) => AnimationConfig
	const tooltips = [tooltip]; // tooltips: ((node: HTMLElement, text: string) => void)[], tooltip: (node: HTMLElement, text: string) => void
	const list = [1, 2, 3]; // list: number[]
	const duration = 200; // duration: 200
</script>

{#each list as item (item)} <!-- list: number[], item: number, item: number -->
	<li
		transition:transitions[0].fade={{ duration }} <!-- transitions[0].fade: (node: Element, { delay, duration, easing }?: FadeParams | undefined) => TransitionConfig, duration: number, duration: number -->
		animate:animations[0].flip={{ duration }} <!-- animations[0].flip: (node: Element, { from, to }: { from: DOMRect; to: DOMRect; }, params?: FlipParams | undefined) => AnimationConfig, duration: number, duration: number -->
		use:actions[0].tooltip={String(item)} <!-- actions[0].tooltip: (node: HTMLElement, text: string) => void, String(item): string -->
	>
		{item} <!-- item: number -->
	</li>
{/each}
{#each list as item (item)} <!-- list: number[], item: number, item: number -->
	<li
		in:fades[0]={{ easing: (t) => t }} <!-- fades[0]: (node: Element, { delay, duration, easing }?: FadeParams | undefined) => TransitionConfig, easing: (t: number) => number, t: number, t: number -->
		animate:flips[0]={{ duration: (d) => d }} <!-- flips[0]: (node: Element, { from, to }: { from: DOMRect; to: DOMRect; }, params?: FlipParams | undefined) => AnimationConfig, duration: (d: number) => number, d: number, d: number -->
		use:tooltips[0]={String(item)} <!-- tooltips[0]: (node: HTMLElement, text: string) => void, String(item): string -->
	>
		{item} <!-- item: number -->
	</li>
{/each}
