<script lang="ts">
	import { writable } from 'svelte/store';
	const derived = writable({ deep: async (n: number) => n * 2 });
	const state = writable({ deep: async (n: number) => n * 2 });
	async function run() {
		const a = await $derived.deep(1);
		const b = await $state.deep(1);
		return a + b;
	}
</script>

{run()}
