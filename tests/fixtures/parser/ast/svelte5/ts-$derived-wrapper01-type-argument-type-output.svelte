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
	class A<T extends string> { // A: A<T>, T: T
		c = $derived<(t: T) => this>((t) => (t.length ? this : this)); // c: (t: T) => this, $derived<(t: T) => this>((t) => (t.length ? this : this)): (t: T) => this
	}
</script>

{a.fn('')} {b.fn('')} {new A().c} {d.fn('')} {e('')} {f.fn('')} {g.name} <!-- a.fn(''): number, b.fn(''): number, new A().c: (t: string) => A<string>, d.fn(''): number, e(''): number, f.fn(''): number, g.name: string -->
