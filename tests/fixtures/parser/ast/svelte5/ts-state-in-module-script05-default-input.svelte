<script module lang="ts">
	export const count = $state(0);
</script>

<script lang="ts">
	import { writable } from 'svelte/store';
	const state = writable(0);
	let {
		reset = (data: { $state?: number }) => {
			({ $state = 0 } = data);
		}
	} = $props();
</script>

<button onclick={() => reset({})}>{$state}</button>
