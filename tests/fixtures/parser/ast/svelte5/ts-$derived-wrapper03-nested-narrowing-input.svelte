<script lang="ts">
	let rows = $state([1]);
	let x = $derived.deep(
		rows.map((n) => {
			let name: string | null = $state(null);
			let a = $derived(name?.length ?? 0);
			let b = $derived(n * 2);
			return {
				get a() {
					return a;
				},
				b,
				set: (v: string) => (name = v)
			};
		})
	);
</script>

{x[0].a} {x[0].b}
