<script module lang="ts">
	export const shared = $state({ a: 1 });
	export class Total {
		value = $derived(shared.a * 2);
	}
</script>

<script lang="ts">
	import { writable } from 'svelte/store';
	const state = writable({ a: 1, deep: async (n: number) => n * 2 });
	const derived = writable((s: string) => s.length);
	let view = $effect.tracking() ? 1 : 2;
	async function run() {
		$state = { ...$state, a: $derived('a') };
		return (await $state.deep(1)) + view;
	}
</script>

{shared.a} {$state.a} {$state.a} {$derived('b')} {run()}
{#each [$state.a] as n}{n + $state.a}{/each}
