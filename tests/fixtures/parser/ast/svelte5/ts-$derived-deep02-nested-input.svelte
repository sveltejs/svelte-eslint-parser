<script lang="ts">
	let rows = $state([1, 2]);
	let x = $derived.deep(rows.map((n) => {
		let a = $derived(n * 2);
		let b = $derived(n * 3);
		return { a, b };
	}));
</script>

{x[0].a}
