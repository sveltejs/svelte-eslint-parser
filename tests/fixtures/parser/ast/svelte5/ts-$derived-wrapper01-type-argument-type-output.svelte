<script lang="ts">
	type Fn = (i: string) => number; // Fn: Fn, i: string
	let a = $derived<{ fn: (i: string) => number }>({ fn: (i) => i.length }); // a: { fn: (i: string) => number; }, $derived<{ fn: (i: string) => number }>({ fn: (i) => i.length }): { fn: (i: string) => number; }
	let b = $derived.deep<{ fn: Fn }>({ fn: (i) => i.length }); // b: { fn: Fn; }, $derived.deep<{ fn: Fn }>({ fn: (i) => i.length }): { fn: Fn; }
	let d = ($derived<{ fn: Fn }>)({ fn: (i) => i.length }); // d: { fn: Fn; }, ($derived<{ fn: Fn }>)({ fn: (i) => i.length }): { fn: Fn; }
	let e = ($derived.deep as (f: Fn) => Fn)((i) => i.length); // e: Fn, ($derived.deep as (f: Fn) => Fn)((i) => i.length): Fn
	let f: { fn: Fn } = $derived.deep({ fn: (i) => i.length }); // f: { fn: Fn; }, $derived.deep({ fn: (i) => i.length }): { fn: (i: string) => number; }
	type User = { name: string }; // User: User, name: string
	let user = $state({ name: 'Ada' }); // user: { name: string; }, $state({ name: 'Ada' }): { name: string; }
	let g = $derived.deep<User>(user); // g: User, $derived.deep<User>(user): User
	let h = $derived.deep(structuredClone<User>(user)); // h: User, $derived.deep(structuredClone<User>(user)): User
	let rows = $state([1]); // rows: number[], $state([1]): number[]
	let j = $derived.deep<{ fn: Fn }[]>(rows.map((n) => ({ fn: (i) => i.length + n }))); // j: { fn: Fn; }[], $derived.deep<{ fn: Fn }[]>(rows.map((n) => ({ fn: (i) => i.length + n }))): { fn: Fn; }[]
	let k = $derived.deep<() => Fn>(() => (i) => i.length); // k: () => Fn, $derived.deep<() => Fn>(() => (i) => i.length): () => Fn
	type Formatter = (this: Date) => string; // Formatter: Formatter, this: Date
	let l = ($derived<Formatter>)(function () { // l: Formatter, ($derived<Formatter>)(function () { return this.toISOString(); }): Formatter
		return this.toISOString();
	});
	class B { // B: B
		x: { fn: Fn }; // x: { fn: Fn; }, fn: Fn, Fn: Fn
		y: { fn: Fn } = $derived({ fn: (i) => i.length }); // y: { fn: Fn; }, fn: Fn, Fn: Fn, $derived({ fn: (i) => i.length }): { fn: (i: string) => number; }
		constructor() { // constructor: any
			this.x = $derived.deep({ fn: (i) => i.length }); // this.x: { fn: Fn; }, $derived.deep({ fn: (i) => i.length }): { fn: (i: string) => number; }
		}
	}
	class A<T extends string> { // A: A<T>, T: T
		c = $derived<(t: T) => this>((t) => (t.length ? this : this)); // c: (t: T) => this, $derived<(t: T) => this>((t) => (t.length ? this : this)): (t: T) => this
	}
</script>

{a.fn('')} {b.fn('')} {new A().c} {d.fn('')} {e('')} {f.fn('')} {g.name} {h.name} {j[0].fn('')} {k()('')} {l.call(new Date())} {new B().x.fn('')} <!-- a.fn(''): number, b.fn(''): number, new A().c: (t: string) => A<string>, d.fn(''): number, e(''): number, f.fn(''): number, g.name: string, h.name: string, j[0].fn(''): number, k()(''): number, l.call(new Date()): string, new B().x.fn(''): number -->
