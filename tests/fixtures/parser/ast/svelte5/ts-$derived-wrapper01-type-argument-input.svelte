<script lang="ts">
	type Fn = (i: string) => number;
	let a = $derived<{ fn: (i: string) => number }>({ fn: (i) => i.length });
	let b = $derived.deep<{ fn: Fn }>({ fn: (i) => i.length });
	let d = ($derived<{ fn: Fn }>)({ fn: (i) => i.length });
	let e = ($derived.deep as (f: Fn) => Fn)((i) => i.length);
	let f: { fn: Fn } = $derived.deep({ fn: (i) => i.length });
	type User = { name: string };
	let user = $state({ name: 'Ada' });
	let g = $derived.deep<User>(user);
	let h = $derived.deep(structuredClone<User>(user));
	let rows = $state([1]);
	let j = $derived.deep<{ fn: Fn }[]>(rows.map((n) => ({ fn: (i) => i.length + n })));
	let k = $derived.deep<() => Fn>(() => (i) => i.length);
	type Formatter = (this: Date) => string;
	let l = ($derived<Formatter>)(function () {
		return this.toISOString();
	});
	class B {
		x: { fn: Fn };
		y: { fn: Fn } = $derived({ fn: (i) => i.length });
		constructor() {
			this.x = $derived.deep({ fn: (i) => i.length });
		}
	}
	class A<T extends string> {
		c = $derived<(t: T) => this>((t) => (t.length ? this : this));
	}
</script>

{a.fn('')} {b.fn('')} {new A().c} {d.fn('')} {e('')} {f.fn('')} {g.name} {h.name} {j[0].fn('')} {k()('')} {l.call(new Date())} {new B().x.fn('')}
