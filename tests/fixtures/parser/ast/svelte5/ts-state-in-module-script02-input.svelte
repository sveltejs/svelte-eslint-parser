<script module lang="ts">
	export const shared = $state({ a: 1 });
</script>

<script lang="ts">
	import { writable } from 'svelte/store';
	const state = writable({ a: 1 });
</script>

{shared.a} {$state.a} {$state.a}
