<script lang="ts">
	let rows = $state([1]); // rows: number[], $state([1]): number[]
	let x = $derived.deep( // x: { readonly a: number; b: number; set: (v: string) => string; }[], $derived.deep( rows.map((n) => { let name: string | null = $state(null); let a = $derived(name?.length ?? 0); let b = $derived(n * 2); return { get a() { return a; }, b, set: (v: string) => (name = v) }; }) ): { readonly a: number; b: number; set: (v: string) => string; }[]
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

{x[0].a} {x[0].b} <!-- x[0].a: number, x[0].b: number -->
