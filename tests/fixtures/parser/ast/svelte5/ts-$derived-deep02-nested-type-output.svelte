<script lang="ts">
	let rows = $state([1, 2]); // rows: number[], $state([1, 2]): number[]
	let x = $derived.deep(rows.map((n) => { // x: { a: number; b: number; }[], $derived.deep(rows.map((n) => { let a = $derived(n * 2); let b = $derived(n * 3); return { a, b }; })): { a: number; b: number; }[]
		let a = $derived(n * 2);
		let b = $derived(n * 3);
		return { a, b };
	}));
</script>

{x[0].a} <!-- x[0].a: number -->
