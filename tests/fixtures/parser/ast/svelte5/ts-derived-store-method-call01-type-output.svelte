<script lang="ts">
	import { writable } from 'svelte/store'; // writable: <T>(value?: T | undefined, start?: StartStopNotifier<T> | undefined) => Writable<T>, writable: <T>(value?: T | undefined, start?: StartStopNotifier<T> | undefined) => Writable<T>
	const derived = writable({ deep: () => 1 }); // derived: Writable<{ deep: () => 1; }>, writable({ deep: () => 1 }): Writable<{ deep: () => 1; }>
	let x = $derived.deep(); // x: unknown, $derived.deep(): unknown
</script>

{x} <!-- x: unknown -->
