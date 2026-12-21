<script lang="ts">
	import { fade } from 'svelte/transition';
	import { flip } from 'svelte/animate';
	function tooltip(node: HTMLElement, text: string) {
		node.title = text;
	}
	const transitions = [{ fade }];
	const animations = [{ flip }];
	const actions = [{ tooltip }];
	const fades = [fade];
	const flips = [flip];
	const tooltips = [tooltip];
	const list = [1, 2, 3];
	const duration = 200;
</script>

{#each list as item (item)}
	<li
		transition:transitions[0].fade={{ duration }}
		animate:animations[0].flip={{ duration }}
		use:actions[0].tooltip={String(item)}
	>
		{item}
	</li>
{/each}
{#each list as item (item)}
	<li
		in:fades[0]={{ easing: (t) => t }}
		animate:flips[0]={{ duration: (d) => d }}
		use:tooltips[0]={String(item)}
	>
		{item}
	</li>
{/each}
