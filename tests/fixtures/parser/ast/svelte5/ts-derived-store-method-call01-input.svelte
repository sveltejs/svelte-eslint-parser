<script lang="ts">
	import { writable } from 'svelte/store';
	const derived = writable({ deep: () => 1 });
	let x = $derived.deep();
</script>

{x}
