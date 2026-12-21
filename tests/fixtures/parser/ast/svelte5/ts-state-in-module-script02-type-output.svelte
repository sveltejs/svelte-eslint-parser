<script module lang="ts">
	export const shared = $state({ a: 1 }); // shared: { a: number; }, $state({ a: 1 }): { a: number; }
</script>

<script lang="ts">
	import { writable } from 'svelte/store'; // writable: <T>(value?: T | undefined, start?: StartStopNotifier<T> | undefined) => Writable<T>, writable: <T>(value?: T | undefined, start?: StartStopNotifier<T> | undefined) => Writable<T>
	const state = writable({ a: 1 }); // state: Writable<{ a: number; }>, writable({ a: 1 }): Writable<{ a: number; }>
</script>

{shared.a} {$state.a} {$state.a} <!-- shared.a: number, $state.a: any, $state.a: any -->
