<script lang="ts">
	type Fn = (i: string) => number; // Fn: Fn, i: string
	let a = $derived<{ fn: (i: string) => number }>({ fn: (i) => i.length }); // a: { fn: (i: string) => number; }, $derived<{ fn: (i: string) => number }>({ fn: (i) => i.length }): { fn: (i: string) => number; }
	let b = $derived.deep<{ fn: Fn }>({ fn: (i) => i.length }); // b: { fn: Fn; }, $derived.deep<{ fn: Fn }>({ fn: (i) => i.length }): { fn: Fn; }
	class A<T extends string> { // A: A<T>, T: T
		c = $derived<(t: T) => this>((t) => (t.length ? this : this)); // c: (t: T) => this, $derived<(t: T) => this>((t) => (t.length ? this : this)): (t: T) => this
	}
</script>

{a.fn('')} {b.fn('')} {new A().c} <!-- a.fn(''): number, b.fn(''): number, new A().c: (t: string) => A<string> -->
