<script module lang="ts">
	export type T = typeof $state;
</script>

<script lang="ts">
	import { writable } from 'svelte/store';
	const state = writable({ deep: async (n: number) => n * 2 });
	async function run() {
		return await $state.deep(1);
	}
</script>

{run()}
