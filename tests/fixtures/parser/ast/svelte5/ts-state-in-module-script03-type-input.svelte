<script module lang="ts">
	export type T = typeof $state;
	export function init(make: T) {
		return make(1);
	}
</script>

<script lang="ts">
	import { writable } from 'svelte/store';
	const state = writable({ deep: async (n: number) => n * 2 });
	async function run() {
		return await $state.deep(1);
	}
</script>

{run()}
