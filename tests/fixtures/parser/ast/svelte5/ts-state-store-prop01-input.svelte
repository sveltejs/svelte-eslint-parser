<script lang="ts">
	import type { Writable } from 'svelte/store';
	type Store = Writable<{ deep: (n: number) => Promise<number> }>;
	let { state }: { state: Store } = $props();
	async function run() {
		const x = await $state.deep(1);
		return x;
	}
</script>

{run()}
