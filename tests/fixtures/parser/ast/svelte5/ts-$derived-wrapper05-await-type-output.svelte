<script lang="ts">
	let pending = Promise.resolve({ a: 1 }); // pending: Promise<{ a: number; }>, Promise.resolve({ a: 1 }): Promise<{ a: number; }>
	let name: string | null = $state(null); // name: string | null, $state(null): null
	let x = $derived.deep(await (pending)); // x: { a: number; }, $derived.deep(await (pending)): { a: number; }
	let y = $derived({ name, value: await pending }); // y: { name: string | null; value: { a: number; }; }, $derived({ name, value: await pending }): { name: string | null; value: { a: number; }; }
	let z = $derived<{ fn: (i: string) => number }>({ fn: (i) => i.length, ...(await pending) }); // z: { fn: (i: string) => number; }, $derived<{ fn: (i: string) => number }>({ fn: (i) => i.length, ...(await pending) }): { fn: (i: string) => number; }
	let A = $derived.deep(class { [(await (pending)).a]() {} }); // A: typeof (Anonymous class), $derived.deep(class { [(await (pending)).a]() {} }): typeof (Anonymous class)
	function f() { // f: () => typeof (Anonymous class)
		return $derived.deep(class { [arguments[0]]() {} }); // $derived.deep(class { [arguments[0]]() {} }): typeof (Anonymous class)
	}
	name = 'Ada'; // name: string | null
</script>

{x.a} {y.name} {y.value.a} {z.fn('')} {A} {f()} <!-- x.a: number, y.name: string | null, y.value.a: number, z.fn(''): number, A: typeof (Anonymous class), f(): typeof (Anonymous class) -->
