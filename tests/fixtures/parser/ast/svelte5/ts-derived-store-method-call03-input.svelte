<script lang="ts">
	import { writable } from 'svelte/store';
	const derived = writable({ create: () => writable({ deep: async (n: number) => n + 1 }) });
	const state = $derived.create();
	async function run() {
		return await $state.deep(1);
	}
</script>

{run()}
