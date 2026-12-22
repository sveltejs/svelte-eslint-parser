<script module lang="ts">
	export const count = $state(0);
</script>

<script lang="ts">
	import { writable } from 'svelte/store';
	const state = writable(1);
	const obj = { $state };
	const nested = { a: { $state, b: $state } };
	function set(values: { $state: number }[]) {
		[{ $state }] = values;
		({ $state = 2 } = values[0]);
	}
	let { value = $state }: { value?: number } = $props();
</script>

{obj.$state.toFixed()} {nested.a.$state} {JSON.stringify({ $state })} {value}
<button onclick={() => set([obj])}>set</button>
