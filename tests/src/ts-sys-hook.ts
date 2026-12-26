import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "assert";
import fs from "fs";
import os from "os";
import path from "path";
import { createRequire } from "module";
import { spawnSync } from "child_process";
import { pathToFileURL } from "url";
import ts from "typescript";
import { parseForESLint } from "../../src/index.js";
import { normalizeParserOptions } from "../../src/parser/parser-options.js";
import { svelteToVirtualTypeScript } from "../../src/parser/svelte-to-virtual-ts.js";
import { svelteVersion } from "../../src/parser/svelte-version.js";
import {
  _patchTsSysForTesting,
  _resetTranslationCacheForTesting,
  _setVerboseForTesting,
  rememberParserOptions,
} from "../../src/ts-sys-hook.js";

// Runes-specific suites are Svelte 5 only; the legacy suites run on every
// version in the test matrix, with version-aware assertions.
function describeSvelte5(name: string, fn: () => void): void {
  void describe(name, { skip: !svelteVersion.gte(5) }, fn);
}

// In Svelte 5 the exported value is the non-constructable `Component` function
// type, so `new Foo(...)` only applies to the legacy class component.
function describeLegacyClass(name: string, fn: () => void): void {
  void describe(name, { skip: svelteVersion.gte(5) }, fn);
}

const TS_SCRIPT = `<script lang="ts">
  let count: number = 0;
  function inc(): void { count += 1; }
</script>
<button onclick={inc}>{count}</button>
`;

const JS_SCRIPT = `<script>
  let count = 0;
</script>
<button>{count}</button>
`;

function withTempSvelteFile(
  source: string,
  body: (filePath: string) => void,
): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-sys-hook-"));
  const filePath = path.join(dir, "Component.svelte");
  fs.writeFileSync(filePath, source, "utf-8");
  try {
    body(filePath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function makeParserOptions(filePath: string) {
  return normalizeParserOptions({
    filePath,
    parser: "@typescript-eslint/parser",
    ecmaVersion: 2024,
    sourceType: "module",
  });
}

function translate(source: string): string {
  let result: string | null = null;
  withTempSvelteFile(source, (filePath) => {
    result = svelteToVirtualTypeScript(
      filePath,
      source,
      makeParserOptions(filePath),
    );
  });
  assert.notStrictEqual(result, null, "expected non-null translation");
  return result!;
}

function parseComponent(source: string): ReturnType<typeof parseForESLint> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-sys-hook-"));
  const filePath = path.join(dir, "Component.svelte");
  fs.writeFileSync(filePath, source, "utf-8");
  try {
    return parseForESLint(source, makeParserOptions(filePath));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function dumpComments(
  result: ReturnType<typeof parseForESLint>,
): (string | number)[][] {
  return result.ast.comments.map((comment) => [
    comment.type,
    comment.value,
    ...comment.range,
  ]);
}

/**
 * Run `body` with the hook's stderr warnings intercepted rather than printed, so
 * tests that deliberately create a collision don't leak the warning into a
 * normal test run's output. Non-hook writes pass through untouched.
 */
function interceptHookWarnings<T>(body: () => T): {
  result: T;
  warnings: string[];
} {
  const warnings: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- tsc needs this assertion
  process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
    if (typeof chunk === "string" && chunk.includes("ts-sys-hook")) {
      warnings.push(chunk);
      return true;
    }
    return (original as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;
  try {
    return { result: body(), warnings };
  } finally {
    process.stderr.write = original;
  }
}

/** Collect the hook's stderr warnings while `body` runs. */
function captureWarnings(body: () => void): string[] {
  return interceptHookWarnings(body).warnings;
}

/** Run `body`, swallowing hook warnings the test is not asserting on. */
function withoutHookWarnings<T>(body: () => T): T {
  return interceptHookWarnings(body).result;
}

/**
 * The environment of a child process that imports the parser. `undefined`
 * runs it without `SVELTE_ESLINT_PARSER_EXPERIMENTAL_TS_SYS_HOOK`, even when
 * this process has it, as the `=0` CI job does.
 */
function childEnv(hookFlag: string | undefined): NodeJS.ProcessEnv {
  // eslint-disable-next-line no-process-env -- isolate the hook in a subprocess
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (hookFlag === undefined)
    delete env.SVELTE_ESLINT_PARSER_EXPERIMENTAL_TS_SYS_HOOK;
  else env.SVELTE_ESLINT_PARSER_EXPERIMENTAL_TS_SYS_HOOK = hookFlag;
  return env;
}

const DEFAULT_EVENTS_TYPE =
  "{ [evt: string]: typeof globalThis extends { CustomEvent: { prototype: infer E } } ? E : any }";

/** Mirrors `componentTypeText` in the parser. */
function expectedComponentTypeText(
  props: string,
  events = DEFAULT_EVENTS_TYPE,
  slots = "{ [key: string]: any }",
  exports: string | null = null,
): { value: string; type: string } {
  const typeArgs = `<${props}, ${events}, ${slots}>`;

  function withExports(type: string) {
    return exports == null ? type : `${type} & ${exports}`;
  }

  if (svelteVersion.gte(5)) {
    return {
      value:
        exports == null
          ? `import('svelte').Component<${props}>`
          : `import('svelte').Component<${props}, ${exports}>`,
      type: withExports(`import('svelte').SvelteComponent${typeArgs}`),
    };
  }
  const cls = svelteVersion.gte(4) ? "SvelteComponent" : "SvelteComponentTyped";
  const inst = withExports(`import('svelte').${cls}${typeArgs}`);
  return {
    value: `new (options: import('svelte').ComponentConstructorOptions<${props}>) => ${inst}`,
    type: inst,
  };
}

/** Assert the emitted virtual code carries the expected value/type default export. */
function assertComponentExport(
  code: string,
  props: string,
  events = DEFAULT_EVENTS_TYPE,
  slots = "{ [key: string]: any }",
  exports: string | null = null,
): void {
  const { value, type } = expectedComponentTypeText(
    props,
    events,
    slots,
    exports,
  );
  assert.ok(
    code.includes(`: ${value};`),
    `expected value-side type \`${value}\` in:\n${code}`,
  );
  assert.ok(
    code.includes(`= ${type};`),
    `expected type-side \`${type}\` in:\n${code}`,
  );
  assert.match(code, /declare const \$_svelteComponent\d+:/);
  assert.match(code, /export \{ \$_svelteComponent\d+ as default \};/);
}

describe("svelteToVirtualTypeScript", () => {
  it("returns a virtual TypeScript string for a `<script lang='ts'>` block", () => {
    withTempSvelteFile(TS_SCRIPT, (filePath) => {
      const code = svelteToVirtualTypeScript(
        filePath,
        TS_SCRIPT,
        makeParserOptions(filePath),
      );
      assert.notStrictEqual(code, null, "expected non-null translation");
      assert.match(
        code!,
        /let count: number/,
        "expected the user's TS source to appear in the shim",
      );
    });
  });

  it("translates JavaScript when using the TypeScript parser", () => {
    withTempSvelteFile(JS_SCRIPT, (filePath) => {
      const code = svelteToVirtualTypeScript(
        filePath,
        JS_SCRIPT,
        makeParserOptions(filePath),
      );
      assert.match(code!, /let count = 0/u);
    });
  });

  it("translates when multiple tsconfigRootDir candidates are present", () => {
    // `typescript-eslint` registers one candidate per `eslint.config.js` that
    // uses its shared configs, so a monorepo lint run can hold several.
    const parserPath = createRequire(import.meta.url).resolve(
      "@typescript-eslint/parser",
    );
    const estree: {
      addCandidateTSConfigRootDir: (candidate: string) => void;
      clearCandidateTSConfigRootDirs: () => void;
    } = createRequire(parserPath)("@typescript-eslint/typescript-estree");
    withTempSvelteFile(TS_SCRIPT, (filePath) => {
      estree.addCandidateTSConfigRootDir(path.join(os.tmpdir(), "a"));
      estree.addCandidateTSConfigRootDir(path.join(os.tmpdir(), "b"));
      try {
        const code = svelteToVirtualTypeScript(
          filePath,
          TS_SCRIPT,
          makeParserOptions(filePath),
        );
        assert.notStrictEqual(code, null, "expected non-null translation");
        assert.match(code!, /let count: number/u);
      } finally {
        estree.clearCandidateTSConfigRootDirs();
      }
    });
  });

  it("translates on Windows when the cwd has no drive letter", () => {
    // e.g. a UNC path such as `\\wsl.localhost\Ubuntu\app`, which
    // typescript-eslint rejects as a `tsconfigRootDir`.
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const cwd = Object.getOwnPropertyDescriptor(process, "cwd")!;
    withTempSvelteFile(TS_SCRIPT, (filePath) => {
      Object.defineProperty(process, "platform", { value: "win32" });
      const dir = path.dirname(filePath);
      Object.defineProperty(process, "cwd", { value: () => dir });
      try {
        const code = svelteToVirtualTypeScript(
          filePath,
          TS_SCRIPT,
          makeParserOptions(filePath),
        );
        assert.notStrictEqual(code, null, "expected non-null translation");
        assert.match(code!, /let count: number/u);
      } finally {
        Object.defineProperty(process, "platform", platform);
        Object.defineProperty(process, "cwd", cwd);
      }
    });
  });

  it("returns null when the source cannot be parsed", () => {
    const broken = `<script lang="ts">let x: number =</script>`;
    withTempSvelteFile(broken, (filePath) => {
      const code = svelteToVirtualTypeScript(
        filePath,
        broken,
        makeParserOptions(filePath),
      );
      assert.strictEqual(code, null);
    });
  });
});

describe("rememberParserOptions", () => {
  beforeEach(() => {
    _resetTranslationCacheForTesting();
  });

  it("accepts and discards options without throwing", () => {
    // The hook is a global side-effect; we mostly want to confirm the public
    // priming call is safe to call in any state.
    withTempSvelteFile(TS_SCRIPT, (filePath) => {
      assert.doesNotThrow(() => {
        rememberParserOptions(makeParserOptions(filePath));
      });
    });
  });
});

describe("ts.sys.readFile hook wiring", () => {
  beforeEach(() => {
    _resetTranslationCacheForTesting();
  });

  it("returns the virtual shim for a .svelte path once the sys is patched", () => {
    withTempSvelteFile(TS_SCRIPT, (filePath) => {
      // Track original-readFile calls to prove the hook short-circuits.
      const passthrough: string[] = [];
      const sys = {
        readFile: (p: string) => {
          passthrough.push(p);
          return fs.readFileSync(p, "utf-8");
        },
      };
      _patchTsSysForTesting(sys);
      rememberParserOptions(makeParserOptions(filePath));

      const result = sys.readFile(filePath);
      assert.match(result, /let count: number/, "expected the virtual TS shim");
      assert.deepStrictEqual(
        passthrough,
        [],
        "original readFile must be bypassed for a translatable .svelte path",
      );
    });
  });

  it("falls through to the original readFile for non-.svelte paths", () => {
    withTempSvelteFile(TS_SCRIPT, (filePath) => {
      const tsPath = path.join(path.dirname(filePath), "other.ts");
      fs.writeFileSync(tsPath, "export const x: number = 1;\n", "utf-8");
      const sys = { readFile: (p: string) => fs.readFileSync(p, "utf-8") };
      _patchTsSysForTesting(sys);
      rememberParserOptions(makeParserOptions(filePath));

      assert.strictEqual(sys.readFile(tsPath), "export const x: number = 1;\n");
    });
  });

  it("falls through for JavaScript configured to use espree", () => {
    withTempSvelteFile(JS_SCRIPT, (filePath) => {
      const sys = { readFile: (p: string) => fs.readFileSync(p, "utf-8") };
      _patchTsSysForTesting(sys);
      rememberParserOptions(normalizeParserOptions({ filePath }));

      assert.strictEqual(sys.readFile(filePath), JS_SCRIPT);
    });
  });

  it("translates with fallback options before rememberParserOptions is called", () => {
    withTempSvelteFile(TS_SCRIPT, (filePath) => {
      const sys = { readFile: (p: string) => fs.readFileSync(p, "utf-8") };
      _patchTsSysForTesting(sys);

      const result = sys.readFile(filePath);
      assert.match(
        result,
        /let count: number/,
        "expected the virtual TS shim even before options are known",
      );
    });
  });

  it("re-translates fallback results once real options are known", () => {
    withTempSvelteFile(JS_SCRIPT, (filePath) => {
      const sys = { readFile: (p: string) => fs.readFileSync(p, "utf-8") };
      _patchTsSysForTesting(sys);

      // As the documented language map does, the fallback types no
      // JavaScript component.
      assert.strictEqual(sys.readFile(filePath), JS_SCRIPT);

      // These options use the TS parser for JavaScript too, so the component
      // is typed now, which proves the fallback result was dropped rather than
      // served from cache.
      rememberParserOptions(makeParserOptions(filePath));
      assert.notStrictEqual(sys.readFile(filePath), JS_SCRIPT);
    });
  });

  it("translates a TypeScript component with options for JavaScript only", () => {
    withTempSvelteFile(TS_SCRIPT, (filePath) => {
      const sys = { readFile: (p: string) => fs.readFileSync(p, "utf-8") };
      _patchTsSysForTesting(sys);
      // e.g. the latest parse was in a config block for JavaScript.
      rememberParserOptions(
        normalizeParserOptions({ filePath, ecmaVersion: 2024 }),
      );
      assert.match(sys.readFile(filePath), /let count: number/);
    });
  });
});

describeSvelte5("synthetic component default export (runes, Svelte 5)", () => {
  it("recovers the props type from an annotated `$props()` declaration", () => {
    const code = translate(`<script lang="ts">
  let { value, count = 0 }: { value: string; count?: number } = $props();
</script>
<p>{value}{count}</p>`);
    assertComponentExport(code, `{ value: string; count?: number }`);
  });

  it("references a named props interface as-is", () => {
    const code = translate(`<script lang="ts">
  interface Props { a: number; b?: string }
  let props: Props = $props();
</script>
<p>{props.a}</p>`);
    assertComponentExport(code, `Props`);
  });

  it("infers an un-annotated `$props()` via a `typeof` probe of the defaults", () => {
    // Required props are `any`; defaulted props get their type from the probe.
    const code = translate(`<script lang="ts">
  let { value, count = 0 } = $props();
</script>
<p>{value}{count}</p>`);
    assert.match(code, /const \$_propsProbe\d+ = \{ count: \(0\) \};/);
    assert.match(
      code,
      /import\('svelte'\)\.Component<\{ \[K in keyof typeof \$_propsProbe\d+\]\?: \(typeof \$_propsProbe\d+\)\[K\] \} & \{ value: any \}>;/,
    );
  });

  it("keeps a parenthesized default valid in the probe", () => {
    const source = `<script lang="ts">
  let { a = (1, 2) } = $props();
</script>`;
    assert.doesNotThrow(() => parseComponent(source));
    const code = translate(source);
    assert.match(code, /const \$_propsProbe\d+ = \{ a: \(1, 2\) \};/);
    assert.match(
      code,
      /import\('svelte'\)\.Component<\{ \[K in keyof typeof \$_propsProbe\d+\]\?: \(typeof \$_propsProbe\d+\)\[K\] \}>;/,
    );
  });

  it("degrades defaults with no inhabitable inferred type to optional `any`", () => {
    const code = translate(`<script lang="ts">
  let { items = [], error = null, v = undefined, w = void 0 } = $props();
</script>`);
    assertComponentExport(
      code,
      `{ items?: any[]; error?: any; v?: any; w?: any }`,
    );
  });

  it("still probes defaults that infer a usable type", () => {
    const code = translate(`<script lang="ts">
  let { list = [] as string[], one = [1], o = {} } = $props();
</script>`);
    assert.match(
      code,
      /const \$_propsProbe\d+ = \{ list: \(\[\] as string\[\]\), one: \(\[1\]\), o: \(\{\}\) \};/,
    );
  });

  it("widens an `as const` default so importers can pass other values", () => {
    const code = translate(`<script lang="ts">
  let { xs = [1, 2] as const, mode = "dark" as const } = $props();
</script>`);
    assert.match(
      code,
      /const \$_propsProbe\d+ = \{ xs: \(\[1, 2\]\), mode: \("dark"\) \};/,
    );
  });

  it("degrades an `as const` empty array default like a bare one", () => {
    const code = translate(`<script lang="ts">
  let { xs = [] as const } = $props();
</script>`);
    assertComponentExport(code, `{ xs?: any[] }`);
  });

  it("ignores a `<script module>` `$props()` in favor of the instance one", () => {
    const code = translate(`<script module lang="ts">
  const { moduleThing } = $props();
</script>
<script lang="ts">
  let { realProp }: { realProp: string } = $props();
</script>
<p>{realProp}</p>`);
    assertComponentExport(code, `{ realProp: string }`);
  });

  it("ignores a `$props()` nested inside a function", () => {
    const code = translate(`<script lang="ts">
  function f() { const { inner } = $props(); }
  let { real } = $props();
</script>
<p>{real}</p>`);
    assertComponentExport(code, `{ real: any }`);
  });

  it("translates a `generics` attribute with a `const` type parameter", () => {
    const code =
      translate(`<script lang="ts" generics="const T extends readonly string[]">
  let { items }: { items: T } = $props();
</script>
<p>{items.length}</p>`);
    assert.match(code, /type T\s*=\s*readonly string\[\];/u);
    // The modifier stays where TypeScript accepts it.
    assert.match(
      code,
      /function \$_genericPropsScope\d+<const T extends readonly string\[\]>\(\)/u,
    );
    assert.match(
      code,
      /\$\$genericProps<const T extends readonly string\[\]>\(/u,
    );
    // A type alias does not accept it.
    assert.match(
      code,
      /type \$_svelteComponent\d+<T extends readonly string\[\] = /u,
    );
  });

  it("references `generics` type parameters in the recovered props type", () => {
    const code = translate(`<script lang="ts" generics="T">
  let { items, selected }: { items: T[]; selected: T } = $props();
</script>
<p>{selected}</p>`);
    const props = `{ items: T[]; selected: T }`;
    assert.match(code, /type T = unknown;/);
    assert.ok(
      /function \$_genericPropsScope\d+<T>\(\) \{return null as any as \{ items: T\[\]; selected: T \};\}/.test(
        code,
      ) &&
        code.includes(
          `: import('svelte').Component<${props}> & { $$genericProps<T>(props: Partial<ReturnType<typeof $_genericPropsScope`,
        ),
      code,
    );
  });

  it("recovers the props type from a `$props() as Props` cast", () => {
    const code = translate(`<script lang="ts">
  interface Props { v: string }
  let p = $props() as Props;
</script>
<p>{p.v}</p>`);
    assertComponentExport(code, `Props`);
  });

  it("recovers the props type from a `$props() satisfies Props` expression", () => {
    const code = translate(`<script lang="ts">
  interface Props { v: string }
  let p = $props() satisfies Props;
</script>
<p>{p.v}</p>`);
    assertComponentExport(code, `Props`);
  });

  it("recovers the outermost type from stacked `as` casts", () => {
    const code = translate(`<script lang="ts">
  interface Inner { v: string }
  interface Outer { v: string }
  let p = $props() as Inner as Outer;
</script>
<p>{p.v}</p>`);
    assertComponentExport(code, `Outer`);
  });

  it("recovers the outermost type from a `satisfies` followed by an `as`", () => {
    const code = translate(`<script lang="ts">
  interface Inner { v: string }
  interface Outer { v: string }
  let p = $props() satisfies Inner as Outer;
</script>
<p>{p.v}</p>`);
    assertComponentExport(code, `Outer`);
  });

  it("looks through a non-null assertion to the declared annotation", () => {
    const code = translate(`<script lang="ts">
  interface Props { v: string }
  let p: Props = $props()!;
</script>
<p>{p.v}</p>`);
    assertComponentExport(code, `Props`);
  });

  it("looks through a non-null assertion to a following `as` cast", () => {
    const code = translate(`<script lang="ts">
  interface Props { v: string }
  let p = $props()! as Props;
</script>
<p>{p.v}</p>`);
    assertComponentExport(code, `Props`);
  });

  it("is not swallowed by a trailing line comment with no following newline", () => {
    const code = translate(
      `<script lang="ts">let { v }: { v: string } = $props() // trailing</script>`,
    );
    assert.match(code, /\ndeclare const \$_svelteComponent\d+:/);
    assertComponentExport(code, `{ v: string }`);
  });

  it("keeps enumerated props and opens the type for a rest element", () => {
    const code = translate(`<script lang="ts">
  let { value, ...rest } = $props();
</script>
<p>{value}</p>`);
    assertComponentExport(code, `{ value: any } & { [key: string]: any }`);
  });

  it("opens the type for a computed key without discarding the other props", () => {
    const code = translate(`<script lang="ts">
  const k = "a";
  let { count = 0, [k]: v } = $props();
</script>
<p>{count}{v}</p>`);
    const probe = /const (\$_propsProbe\d+) = /u.exec(code)?.[1];
    assert.ok(probe, `expected a props probe in:\n${code}`);
    assertComponentExport(
      code,
      `{ [K in keyof typeof ${probe}]?: (typeof ${probe})[K] } & { [key: string]: any }`,
    );
  });

  it("resolves a computed key that is a string literal", () => {
    const code = translate(`<script lang="ts">
  let { ["a"]: a, b } = $props();
</script>
<p>{a}{b}</p>`);
    assertComponentExport(code, `{ "a": any; b: any }`);
  });

  it("resolves a computed key that is a numeric literal", () => {
    const code = translate(`<script lang="ts">
  let { [0]: zero } = $props();
</script>
<p>{zero}</p>`);
    assertComponentExport(code, `{ 0: any }`);
  });

  it("keeps a numeric-literal key without opening the whole prop set", () => {
    const code = translate(`<script lang="ts">
  let { 0: zero, name } = $props();
</script>
<p>{zero}{name}</p>`);
    assertComponentExport(code, `{ 0: any; name: any }`);
  });

  it("opens the type for a bigint key, which no type literal can name", () => {
    const code = translate(`<script lang="ts">
  let { 0n: big, name } = $props();
</script>
<p>{big}{name}</p>`);
    assertComponentExport(code, `{ name: any } & { [key: string]: any }`);
  });

  // A prop destructured twice would emit the key twice, a TS2300 duplicate
  // identifier on the producer side. The first occurrence wins.
  it("emits a doubly-destructured prop only once", () => {
    const code = translate(`<script lang="ts">
  let { a, a: b } = $props();
</script>
<p>{a}{b}</p>`);
    assertComponentExport(code, `{ a: any }`);
  });

  it("deduplicates a string-literal key against its identifier form", () => {
    const code = translate(`<script lang="ts">
  let { "a": x, a: y } = $props();
</script>
<p>{x}{y}</p>`);
    assertComponentExport(code, `{ "a": any }`);
  });

  it("deduplicates numeric keys that name the same property", () => {
    const code = translate(`<script lang="ts">
  let { 1e3: p, 1_000: q } = $props();
</script>
<p>{p}{q}</p>`);
    assertComponentExport(code, `{ 1e3: any }`);
  });

  it("deduplicates across the required and defaulted buckets", () => {
    const code = translate(`<script lang="ts">
  let { a = 0, a: b } = $props();
</script>
<p>{a}{b}</p>`);
    const probe = /const (\$_propsProbe\d+) = /u.exec(code)?.[1];
    assert.ok(probe, `expected a props probe in:\n${code}`);
    assertComponentExport(
      code,
      `{ [K in keyof typeof ${probe}]?: (typeof ${probe})[K] }`,
    );
  });

  it("keeps distinct numeric and string keys apart", () => {
    const code = translate(`<script lang="ts">
  let { 0: x, "1": y } = $props();
</script>
<p>{x}{y}</p>`);
    assertComponentExport(code, `{ 0: any; "1": any }`);
  });

  it("accepts no props at all for an empty destructuring", () => {
    const code = translate(`<script lang="ts">
  let {} = $props();
</script>
<p>hi</p>`);
    assertComponentExport(code, `{ [key: string]: never }`);
  });

  it("falls back to a permissive props type when there is no recoverable `$props()`", () => {
    const code = translate(`<script lang="ts">
  let count = $state(0);
</script>
<p>{count}</p>`);
    assertComponentExport(code, `{ [key: string]: any }`);
  });

  it("exposes the default export as both a value and a type", () => {
    // The export must carry both meanings: `ComponentProps<typeof Foo>` needs
    // the value, `ComponentEvents<Foo>` needs the type.
    const code = translate(`<script lang="ts">
  let { value }: { value: string } = $props();
</script>
<p>{value}</p>`);
    assert.match(code, /declare const \$_svelteComponent\d+:/);
    assert.match(code, /type \$_svelteComponent\d+ = /);
    assert.match(code, /export \{ \$_svelteComponent\d+ as default \};/);
  });

  it("types the exported value as the Svelte 5 `Component` (for `typeof Foo`)", () => {
    const code = translate(`<script lang="ts">
  let { value }: { value: string } = $props();
</script>
<p>{value}</p>`);
    assert.match(
      code,
      /declare const \$_svelteComponent\d+: import\('svelte'\)\.Component<\{ value: string \}>;/,
    );
    assert.match(
      code,
      /type \$_svelteComponent\d+ = import\('svelte'\)\.SvelteComponent</,
    );
  });

  it("does not emit a default export when the user already has one", () => {
    const code = translate(`<script lang="ts" module>
  export default 42;
</script>
<script lang="ts">
  let { value }: { value: string } = $props();
</script>
<p>{value}</p>`);
    assert.doesNotMatch(code, /export \{ \$_svelteComponent\d+ as default \};/);
    assert.match(code, /export default 42/);
  });

  it("does not emit a default export when the user has `export { x as default }`", () => {
    const code = translate(`<script lang="ts" module>
  const x = 42;
  export { x as default };
</script>
<script lang="ts">
  let { value }: { value: string } = $props();
</script>
<p>{value}</p>`);
    assert.doesNotMatch(code, /export \{ \$_svelteComponent\d+ as default \};/);
  });
});

describe("synthetic component default export (legacy, all versions)", () => {
  it("synthesizes props from legacy `export let` declarations", () => {
    const code = translate(`<script lang="ts">
  export let value: string;
  export let count = 0;
</script>
<p>{value}{count}</p>`);
    const probe = /const (\$_legacyPropsProbe\d+) = /u.exec(code)?.[1];
    assertComponentExport(
      code,
      `{ value: string; count?: (typeof ${probe} extends () => infer P ? P : never)["count"] }`,
    );
  });

  it("marks `export let` props with a default value as optional", () => {
    const code = translate(`<script lang="ts">
  export let value: string = "x";
</script>
<p>{value}</p>`);
    assertComponentExport(code, `{ value?: string }`);
  });

  it("uses a legacy `$$Props` interface, taking priority over `export let`", () => {
    const code = translate(`<script lang="ts">
  interface $$Props { value: string; count?: number }
  export let value: string;
  export let count = 0;
</script>
<p>{value}{count}</p>`);
    assertComponentExport(code, `$$Props`);
  });

  it("uses a legacy `$$Props` type alias", () => {
    const code = translate(`<script lang="ts">
  type $$Props = { a: number };
  export let a: number;
</script>
<p>{a}</p>`);
    assertComponentExport(code, `$$Props`);
  });

  it("wires legacy `$$Events` and `$$Slots` into the component type", () => {
    const code = translate(`<script lang="ts">
  interface $$Props { value: string }
  interface $$Events { foo: CustomEvent<number> }
  interface $$Slots { default: {} }
  export let value: string;
</script>
<p>{value}</p>`);
    assertComponentExport(code, `$$Props`, `$$Events`, `$$Slots`);
  });

  it("falls back to a permissive props type when none can be recovered", () => {
    const code = translate(`<script lang="ts">
  let value = 1;
</script>
<p>{value}</p>`);
    assertComponentExport(code, `{ [key: string]: any }`);
  });

  // Renamed exports of a top-level `let` are props too.
  it("treats `export { className as class }` as a `class` prop", () => {
    const code = translate(`<script lang="ts">
  let className: string = "";
  export { className as class };
</script>
<div class={className}></div>`);
    assertComponentExport(code, `{ class?: string }`);
  });

  it("treats a renamed `export { foo as bar }` of a top-level `let` as a prop", () => {
    const code = translate(`<script lang="ts">
  let foo: number;
  export { foo as bar };
</script>
<p>{foo}</p>`);
    // The local's annotation is used as-is, mirroring the `export let` path.
    assertComponentExport(code, `{ bar: number }`);
  });

  it("infers a renamed export's type via `typeof` when the local is un-annotated", () => {
    const code = translate(`<script lang="ts">
  let foo = 0;
  export { foo as bar };
</script>
<p>{foo}</p>`);
    const probe = /const (\$_legacyPropsProbe\d+) = /u.exec(code)?.[1];
    assertComponentExport(
      code,
      `{ bar?: (typeof ${probe} extends () => infer P ? P : never)["foo"] }`,
    );
  });

  it("treats a renamed export whose local is not a top-level `let` as an instance export", () => {
    const code = translate(`<script lang="ts">
  function helper() {}
  export { helper as onClick };
  export let value: string;
</script>
<p>{value}</p>`);
    assertComponentExport(
      code,
      `{ value: string }`,
      undefined,
      undefined,
      `{ onClick: typeof helper }`,
    );
  });

  // Instance/module boundary: `result.ast.body` concatenates both scripts, so a
  // module-context declaration must not leak into the instance component type.
  it("does not treat a module-script `export let` as a prop", () => {
    const code = translate(`<script lang="ts" context="module">
  export let shared = 1;
</script>
<script lang="ts">
  export let value: string;
</script>
<p>{value}</p>`);
    assertComponentExport(code, `{ value: string }`);
  });

  it("ignores a `$$Props` declared in the module script", () => {
    const code = translate(`<script lang="ts" context="module">
  interface $$Props { fromModule: number }
</script>
<script lang="ts">
  export let value: string;
</script>
<p>{value}</p>`);
    // The module `$$Props` is ignored, so the instance `export let` synthesis wins.
    assertComponentExport(code, `{ value: string }`);
  });

  it("ignores `$$Events`/`$$Slots` declared in the module script", () => {
    const code = translate(`<script lang="ts" context="module">
  interface $$Events { foo: CustomEvent<number> }
  interface $$Slots { default: {} }
</script>
<script lang="ts">
  export let value: string;
</script>
<p>{value}</p>`);
    // Module-declared `$$Events`/`$$Slots` are not honored; events/slots stay permissive.
    assertComponentExport(code, `{ value: string }`);
  });

  it("keeps an instance `export let` without a semicolon before the module script", () => {
    const code = translate(`<script lang="ts">
  export let value: string
</script>
<script lang="ts" context="module">
  (globalThis as any).loaded = true;
</script>
<p>{value}</p>`);
    assertComponentExport(code, `{ value: string }`);
  });

  // `type` is not a script-context attribute, so `<script type="module">` is an
  // instance script. Only `context="module"` (and Svelte 5's `module`) make one.
  it('treats a lone `<script type="module">` as the instance script', () => {
    const code = translate(`<script type="module" lang="ts">
  export let value: string;
</script>
<p>{value}</p>`);
    assertComponentExport(code, `{ value: string }`);
  });

  it('does not leak a module-script `export let` into a `<script type="module">` instance', () => {
    const code = translate(`<script context="module" lang="ts">
  export let shared = 1;
</script>
<script type="module" lang="ts">
  export let value: string;
</script>
<p>{value}</p>`);
    assertComponentExport(code, `{ value: string }`);
  });

  it('ignores a module-script `$$Props` when the instance is `<script type="module">`', () => {
    const code = translate(`<script context="module" lang="ts">
  interface $$Props { fromModule: number }
</script>
<script type="module" lang="ts">
  export let value: string;
</script>
<p>{value}</p>`);
    assertComponentExport(code, `{ value: string }`);
  });

  // Open props: a component reading `$$props`/`$$restProps` accepts arbitrary
  // attributes, so the synthesized (closed) props type is opened.
  it("opens the synthesized props type when `$$restProps` is referenced", () => {
    const code = translate(`<script lang="ts">
  export let value: string;
  $$restProps;
</script>
<p>{value}</p>`);
    assertComponentExport(code, `{ value: string } & { [key: string]: any }`);
  });

  it("opens the synthesized props type when `$$props` is referenced", () => {
    const code = translate(`<script lang="ts">
  export let value: string;
  const all = $$props;
</script>
<p>{value}{all}</p>`);
    assertComponentExport(code, `{ value: string } & { [key: string]: any }`);
  });

  it("keeps an authored `$$Props` type authoritative even with `$$restProps`", () => {
    const code = translate(`<script lang="ts">
  interface $$Props { value: string }
  export let value: string;
  $$restProps;
</script>
<p>{value}</p>`);
    // `$$Props` is used as-is (the user owns the open/closed decision there).
    assertComponentExport(code, `$$Props`);
  });

  // Version-agnostic guards, exercised with legacy `export let` components.
  it("is not swallowed by a trailing line comment with no following newline", () => {
    const code = translate(
      `<script lang="ts">export let v: string // trailing</script>`,
    );
    assert.match(code, /\ndeclare const \$_svelteComponent\d+:/);
    assertComponentExport(code, `{ v: string }`);
  });

  it("does not emit a default export when the user already has one", () => {
    const code = translate(`<script lang="ts" context="module">
  export default 42;
</script>
<script lang="ts">
  export let value: string;
</script>
<p>{value}</p>`);
    assert.doesNotMatch(code, /export \{ \$_svelteComponent\d+ as default \};/);
    assert.match(code, /export default 42/);
  });

  it("does not emit a default export when the user has `export { x as default }`", () => {
    const code = translate(`<script lang="ts" context="module">
  const x = 42;
  export { x as default };
</script>
<script lang="ts">
  export let value: string;
</script>
<p>{value}</p>`);
    assert.doesNotMatch(code, /export \{ \$_svelteComponent\d+ as default \};/);
  });
});

// The `<script module>` shorthand is Svelte 5 only; the `context="module"`
// equivalents live in the all-versions suite above.
describeSvelte5("instance/module boundary with `<script module>`", () => {
  it('does not leak a `<script module>` `export let` into a `<script type="module">` instance', () => {
    const code = translate(`<script module lang="ts">
  export let shared = 1;
</script>
<script type="module" lang="ts">
  export let value: string;
</script>
<p>{value}</p>`);
    assertComponentExport(code, `{ value: string }`);
  });
});

// The end-to-end suites type-check a consumer `.ts` against the virtual code
// produced for a `.svelte` component: the importer experience.
const require2 = createRequire(import.meta.url);
const sveltePackageJson = require2("svelte/package.json");
// Svelte 3 ships its runtime types at `types/runtime/index.d.ts`, Svelte 4/5 at
// `types/index.d.ts`; read the location from the package's `types` field.
const svelteTypesPath = path.join(
  path.dirname(require2.resolve("svelte/package.json")),
  sveltePackageJson.types ??
    sveltePackageJson.exports?.["."]?.types ??
    "types/index.d.ts",
);
// Fail loudly if that path rots, instead of silently type-checking the e2e
// consumers against a missing `svelte` module.
assert.ok(
  fs.existsSync(svelteTypesPath),
  `resolved svelte types path does not exist: ${svelteTypesPath}`,
);

// Diagnostic codes meaning the synthetic export itself is structurally broken:
// a missing module, an unresolved name, or a non-existent Svelte helper type.
// These must never appear on the producer file, or importers silently
// type-check against `any`.
const PRODUCER_STRUCTURAL_CODES = new Set([2304, 2307, 2503, 2551, 2552, 2694]);

/**
 * Type-check a consumer `.ts` against the virtual code produced for a `.svelte`
 * component. Only the consumer's diagnostics are returned, since the producer
 * has pre-existing ones of its own, but the producer is still asserted free of
 * `PRODUCER_STRUCTURAL_CODES` so its rot can't pass behind a clean consumer.
 */
function typeCheckConsumer(
  componentSource: string,
  consumerBody: string,
): ts.Diagnostic[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "component-export-"));
  try {
    const componentVirtual = svelteToVirtualTypeScript(
      path.join(dir, "Foo.svelte"),
      componentSource,
      makeParserOptions(path.join(dir, "Foo.svelte")),
    );
    assert.notStrictEqual(componentVirtual, null);
    fs.writeFileSync(path.join(dir, "Foo.ts"), componentVirtual!, "utf-8");
    fs.writeFileSync(
      path.join(dir, "Bar.ts"),
      `import Foo from "./Foo";\n${consumerBody}\n`,
      "utf-8",
    );

    const program = ts.createProgram(
      [path.join(dir, "Foo.ts"), path.join(dir, "Bar.ts")],
      {
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        types: [],
        baseUrl: dir,
        paths: { svelte: [svelteTypesPath] },
      },
    );
    const barPath = path.join(dir, "Bar.ts");
    const fooPath = path.join(dir, "Foo.ts");
    const all = [
      ...program.getSemanticDiagnostics(),
      ...program.getSyntacticDiagnostics(),
    ];
    const producerStructural = all.filter(
      (d) =>
        d.file?.fileName === fooPath && PRODUCER_STRUCTURAL_CODES.has(d.code),
    );
    assert.deepStrictEqual(
      producerStructural.map((d) => d.code),
      [],
      `producer Foo.ts has structural diagnostics: ${producerStructural
        .map(
          (d) =>
            `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`,
        )
        .join("; ")}`,
    );
    return all.filter((d) => d.file?.fileName === barPath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describeSvelte5(
  "imported component prop types, runes (end-to-end type check)",
  () => {
    const COMPONENT = `<script lang="ts">
  let { value, count = 0 }: { value: string; count?: number } = $props();
</script>
<p>{value}{count}</p>`;

    it("resolves a prop to its declared type for importers", () => {
      const diagnostics = typeCheckConsumer(
        COMPONENT,
        `const value: import("svelte").ComponentProps<typeof Foo>["value"] = 123;`,
      );
      // `value` is `string`, so assigning a number must be a type error.
      assert.ok(
        diagnostics.some((d) => d.code === 2322),
        `expected TS2322 (number not assignable to string), got: ${diagnostics
          .map((d) => d.code)
          .join(", ")}`,
      );
    });

    it("accepts correctly typed prop values from importers", () => {
      const diagnostics = typeCheckConsumer(
        COMPONENT,
        `const value: import("svelte").ComponentProps<typeof Foo>["value"] = "hello";\nconst count: import("svelte").ComponentProps<typeof Foo>["count"] = 5;\nvoid value; void count;`,
      );
      assert.deepStrictEqual(
        diagnostics.map((d) => d.code),
        [],
        `expected no diagnostics, got: ${diagnostics
          .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))
          .join("; ")}`,
      );
    });

    // The `typeof` probe lets TS infer arbitrary default types, not just literals.
    // Each case checks the importer-side resolved type via a good + bad assignment.
    const INFERRED_DEFAULTS: {
      name: string;
      prop: string;
      decl: string;
      good: string;
      bad: string;
    }[] = [
      {
        name: "number literal",
        prop: "n",
        decl: "n = 0",
        good: "1",
        bad: '"x"',
      },
      {
        name: "negative number",
        prop: "n",
        decl: "n = -1",
        good: "-2",
        bad: '"x"',
      },
      { name: "string", prop: "s", decl: 's = "x"', good: '"y"', bad: "1" },
      { name: "boolean", prop: "b", decl: "b = false", good: "true", bad: "1" },
      {
        name: "array",
        prop: "a",
        decl: "a = [1, 2]",
        good: "[3]",
        bad: '["x"]',
      },
      {
        name: "object",
        prop: "o",
        decl: "o = { x: 1 }",
        good: "{ x: 2 }",
        bad: '{ x: "s" }',
      },
      {
        name: "$bindable(literal)",
        prop: "v",
        decl: "v = $bindable(0)",
        good: "5",
        bad: '"x"',
      },
      {
        name: "string-literal key",
        prop: "data-id",
        decl: '"data-id": id = 1',
        good: "2",
        bad: '"x"',
      },
    ];
    for (const c of INFERRED_DEFAULTS) {
      it(`infers and enforces an un-annotated default (${c.name})`, () => {
        const component = `<script lang="ts">\n  let { ${c.decl} } = $props();\n</script>`;
        const t = `import("svelte").ComponentProps<typeof Foo>[${JSON.stringify(c.prop)}]`;
        const good = typeCheckConsumer(
          component,
          `const ok: ${t} = ${c.good};`,
        );
        assert.deepStrictEqual(
          good.map((d) => d.code),
          [],
          `expected ${c.good} to be accepted, got: ${good
            .map((d) => ts.flattenDiagnosticMessageText(d.messageText, " "))
            .join("; ")}`,
        );
        const bad = typeCheckConsumer(component, `const ng: ${t} = ${c.bad};`);
        assert.ok(
          bad.some((d) => d.code === 2322),
          `expected ${c.bad} to be rejected (TS2322), got: ${bad
            .map((d) => d.code)
            .join(", ")}`,
        );
      });
    }

    it("still resolves defaults alongside a rest element", () => {
      const component = `<script lang="ts">\n  let { count = 0, ...rest } = $props();\n</script>`;
      const t = `import("svelte").ComponentProps<typeof Foo>["count"]`;
      const good = typeCheckConsumer(component, `const ok: ${t} = 5;`);
      assert.deepStrictEqual(
        good.map((d) => d.code),
        [],
        `expected 5 to be accepted, got: ${good
          .map((d) => ts.flattenDiagnosticMessageText(d.messageText, " "))
          .join("; ")}`,
      );
      const bad = typeCheckConsumer(component, `const ng: ${t} = "x";`);
      assert.ok(
        bad.some((d) => d.code === 2322),
        `expected "x" to be rejected (TS2322), got: ${bad
          .map((d) => d.code)
          .join(", ")}`,
      );
    });

    it("accepts arbitrary extra props when a rest element is present", () => {
      // Annotating the object is what exercises the open type: `mount()` infers
      // its props from the argument, so it never rejects an extra property.
      const diagnostics = typeCheckConsumer(
        `<script lang="ts">\n  let { count = 0, ...rest } = $props();\n</script>`,
        `const p: import("svelte").ComponentProps<typeof Foo> = { count: 1, anything: "ok" };\nvoid p;`,
      );
      assert.deepStrictEqual(
        diagnostics.map((d) => d.code),
        [],
        `expected no diagnostics, got: ${diagnostics
          .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))
          .join("; ")}`,
      );
    });

    // A default whose inferred type is uninhabitable (`never[]`, `null`,
    // `undefined`) would reject every value an importer can pass.
    const DEGENERATE_DEFAULTS: { name: string; decl: string; value: string }[] =
      [
        { name: "empty array", decl: "items = []", value: '["a"]' },
        { name: "null", decl: "items = null", value: "new Error()" },
        { name: "undefined", decl: "items = undefined", value: "1" },
      ];
    for (const c of DEGENERATE_DEFAULTS) {
      it(`lets importers pass any value for a degraded default (${c.name})`, () => {
        const diagnostics = typeCheckConsumer(
          `<script lang="ts">\n  let { ${c.decl} } = $props();\n</script>`,
          `const ok: import("svelte").ComponentProps<typeof Foo>["items"] = ${c.value};\nvoid ok;`,
        );
        assert.deepStrictEqual(
          diagnostics.map((d) => d.code),
          [],
          `expected ${c.value} to be accepted, got: ${diagnostics
            .map((d) => ts.flattenDiagnosticMessageText(d.messageText, " "))
            .join("; ")}`,
        );
      });
    }

    // `as const` would freeze the default into a narrow literal type, so an
    // importer passing any other value of the same shape would be rejected.
    const AS_CONST_DEFAULTS: { name: string; decl: string; value: string }[] = [
      { name: "tuple", decl: "xs = [1, 2] as const", value: "[3, 4]" },
      { name: "string", decl: 'mode = "dark" as const', value: '"light"' },
    ];
    for (const c of AS_CONST_DEFAULTS) {
      it(`lets importers pass another value for an \`as const\` default (${c.name})`, () => {
        const prop = c.decl.slice(0, c.decl.indexOf(" "));
        const diagnostics = typeCheckConsumer(
          `<script lang="ts">\n  let { ${c.decl} } = $props();\n</script>`,
          `const ok: import("svelte").ComponentProps<typeof Foo>["${prop}"] = ${c.value};\nvoid ok;`,
        );
        assert.deepStrictEqual(
          diagnostics.map((d) => d.code),
          [],
          `expected ${c.value} to be accepted, got: ${diagnostics
            .map((d) => ts.flattenDiagnosticMessageText(d.messageText, " "))
            .join("; ")}`,
        );
      });
    }

    it("does not let a `<script module>` `$props()` hijack the instance props", () => {
      const diagnostics = typeCheckConsumer(
        `<script module lang="ts">\n  const { moduleThing } = $props();\n</script>\n<script lang="ts">\n  let { realProp }: { realProp: string } = $props();\n</script>`,
        `import { mount } from "svelte";\nmount(Foo, { target: null as any, props: { realProp: "hi" } });`,
      );
      assert.deepStrictEqual(
        diagnostics.map((d) => d.code),
        [],
        `expected no diagnostics, got: ${diagnostics
          .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))
          .join("; ")}`,
      );
    });

    it("works with Svelte 5 `mount(Foo, ...)` value usage and checks props", () => {
      const diagnostics = typeCheckConsumer(
        COMPONENT,
        `import { mount } from "svelte";\nmount(Foo, { target: null as any, props: { value: "x" } });`,
      );
      assert.deepStrictEqual(
        diagnostics.map((d) => d.code),
        [],
        `expected no diagnostics for mount(Foo, ...), got: ${diagnostics
          .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))
          .join("; ")}`,
      );
    });

    it("rejects wrong prop types via Svelte 5 `mount(Foo, ...)`", () => {
      const diagnostics = typeCheckConsumer(
        COMPONENT,
        `import { mount } from "svelte";\nmount(Foo, { target: null as any, props: { value: 123 } });`,
      );
      assert.ok(
        diagnostics.some((d) => d.code === 2322 || d.code === 2769),
        `expected a prop type error from mount(Foo, ...), got: ${diagnostics
          .map((d) => d.code)
          .join(", ")}`,
      );
    });

    it("resolves generic component props (type params as their constraint) for importers", () => {
      const genericComponent = `<script lang="ts" generics="T extends string">
  let { v }: { v: T } = $props();
</script>
<p>{v}</p>`;
      const diagnostics = typeCheckConsumer(
        genericComponent,
        `const v: import("svelte").ComponentProps<typeof Foo>["v"] = 123;`,
      );
      assert.ok(
        diagnostics.some((d) => d.code === 2322),
        `expected TS2322 (number not assignable to string), got: ${diagnostics
          .map((d) => d.code)
          .join(", ")}`,
      );
    });

    it("resolves props of a generic component with a `const` type parameter for importers", () => {
      const genericComponent = `<script lang="ts" generics="const T extends string">
  let { v }: { v: T } = $props();
</script>
<p>{v}</p>`;
      const diagnostics = typeCheckConsumer(
        genericComponent,
        `const v: import("svelte").ComponentProps<typeof Foo>["v"] = 123;`,
      );
      assert.ok(
        diagnostics.some((d) => d.code === 2322),
        `expected TS2322 (number not assignable to string), got: ${diagnostics
          .map((d) => d.code)
          .join(", ")}`,
      );
    });
  },
);

describe("imported component prop types, legacy (end-to-end type check)", () => {
  const LEGACY_COMPONENT = `<script lang="ts">
  export let value: string;
  export let count = 0;
</script>
<p>{value}{count}</p>`;

  it("resolves legacy `export let` props to their declared type for importers", () => {
    // Svelte-4-style `ComponentProps<Foo>` uses `Foo` as a *type* (the instance),
    // which the type-side alias provides on every version.
    const diagnostics = typeCheckConsumer(
      LEGACY_COMPONENT,
      `const value: import("svelte").ComponentProps<Foo>["value"] = 123;`,
    );
    // `value` is `string`, so assigning a number must be a type error.
    assert.ok(
      diagnostics.some((d) => d.code === 2322),
      `expected TS2322 (number not assignable to string), got: ${diagnostics
        .map((d) => d.code)
        .join(", ")}`,
    );
  });

  it("resolves legacy `$$Props` props to their declared type for importers", () => {
    const legacyComponent = `<script lang="ts">
  interface $$Props { value: string; count?: number }
  export let value: string;
  export let count = 0;
</script>
<p>{value}{count}</p>`;
    const diagnostics = typeCheckConsumer(
      legacyComponent,
      `const value: import("svelte").ComponentProps<Foo>["value"] = 123;`,
    );
    assert.ok(
      diagnostics.some((d) => d.code === 2322),
      `expected TS2322 (number not assignable to string), got: ${diagnostics
        .map((d) => d.code)
        .join(", ")}`,
    );
  });

  it("resolves legacy `$$Events` event types for importers", () => {
    const legacyComponent = `<script lang="ts">
  interface $$Events { foo: CustomEvent<number> }
  export let value: string;
</script>
<p>{value}</p>`;
    // `ComponentEvents<Foo>` uses `Foo` as a type. It must resolve (no TS2749)
    // and carry the declared event detail type.
    const diagnostics = typeCheckConsumer(
      legacyComponent,
      `type E = import("svelte").ComponentEvents<Foo>;\nconst bad: E["foo"] = null as unknown as CustomEvent<string>;\nvoid bad;`,
    );
    assert.ok(
      !diagnostics.some((d) => d.code === 2749),
      "expected `Foo` to be usable as a type (no TS2749)",
    );
    assert.ok(
      diagnostics.some((d) => d.code === 2322),
      `expected TS2322 for the wrong event detail type, got: ${diagnostics
        .map((d) => d.code)
        .join(", ")}`,
    );
  });

  it("keeps `Foo` usable as a type even without `$$Events` (no regression)", () => {
    const legacyComponent = `<script lang="ts">
  export let value: string;
</script>
<p>{value}</p>`;
    // Without `$$Events`, any event name is accepted as a `CustomEvent<any>`, as
    // svelte2tsx gives, but `ComponentEvents<Foo>` must still resolve rather
    // than failing with "Foo refers to a value".
    const diagnostics = typeCheckConsumer(
      legacyComponent,
      `type E = import("svelte").ComponentEvents<Foo>;\nconst e: E["anything"] = new CustomEvent("anything");\nvoid e;`,
    );
    assert.deepStrictEqual(
      diagnostics.map((d) => d.code),
      [],
      `expected no diagnostics (events permissive, Foo usable as a type), got: ${diagnostics
        .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))
        .join("; ")}`,
    );
  });

  it("types the events of a component without `$$Events` as `CustomEvent<any>`, not `any`", () => {
    // An `on:foo` handler reads `ComponentEvents<Foo>["foo"]`. svelte2tsx gives
    // a legacy component without `$$Events` a `CustomEvent<any>` there.
    const diagnostics = typeCheckConsumer(
      `<script lang="ts">\n  export let value: string;\n</script>\n<p>{value}</p>`,
      `type E = import("svelte").ComponentEvents<Foo>;
type IsAny<T> = 0 extends 1 & T ? true : false;
const notAny: IsAny<E["foo"]> = false;
const detail: E["foo"]["detail"] = 1;
void notAny; void detail;`,
    );
    assert.deepStrictEqual(
      diagnostics.map((d) =>
        ts.flattenDiagnosticMessageText(d.messageText, " "),
      ),
      [],
    );
  });

  it("keeps the type of a forwarded DOM event", () => {
    const diagnostics = typeCheckConsumer(
      `<script lang="ts">
  import Child from "./Child.svelte";
  type KeyboardEvent = never;
  export let value: string;
</script>
<input {value} on:keydown on:click on:my-event />
<Child on:click on:done />`,
      `type E = import("svelte").ComponentEvents<Foo>;
type IsAny<T> = 0 extends 1 & T ? true : false;
declare const keydown: E["keydown"];
const key: string = keydown.key;
const event: KeyboardEvent = keydown;
const notAny: IsAny<E["keydown"]> = false;
// A child component can forward its own event.
const click: IsAny<E["click"]> = true;
const done: IsAny<E["done"]> = true;
const myEvent: IsAny<E["my-event"]> = true;
const other: IsAny<E["other"]> = false;
void key; void event; void notAny; void click; void done; void myEvent; void other;`,
    );
    assert.deepStrictEqual(
      diagnostics.map((d) =>
        ts.flattenDiagnosticMessageText(d.messageText, " "),
      ),
      [],
    );
  });

  it("keeps the type of a DOM event without a handler property or from a special element", () => {
    const diagnostics = typeCheckConsumer(
      `<script lang="ts">export let value: string;</script>
<input {value} on:touchstart on:focusin on:compositionend on:error />
<svelte:window on:keydown />
<svelte:body on:keyup />`,
      `type E = import("svelte").ComponentEvents<Foo>;
type IsAny<T> = 0 extends 1 & T ? true : false;
declare const touch: E["touchstart"];
declare const focus: E["focusin"];
declare const composition: E["compositionend"];
declare const error: E["error"];
declare const keydown: E["keydown"];
declare const keyup: E["keyup"];
const touches: TouchList = touch.touches;
const related: EventTarget | null = focus.relatedTarget;
const data: string = composition.data;
const message: string = error.message;
const key: string = keydown.key;
const upKey: string = keyup.key;
const notAny: [IsAny<E["touchstart"]>, IsAny<E["focusin"]>, IsAny<E["compositionend"]>, IsAny<E["error"]>, IsAny<E["keydown"]>, IsAny<E["keyup"]>] = [false, false, false, false, false, false];
void touches; void related; void data; void message; void key; void upKey; void notAny;`,
    );
    assert.deepStrictEqual(
      diagnostics.map((d) =>
        ts.flattenDiagnosticMessageText(d.messageText, " "),
      ),
      [],
    );
  });

  it("adds no type error in a project without the DOM types", () => {
    const code = translate(
      '<script lang="ts">export let value: string;</script><input {value} on:keydown on:touchstart on:focusin /><svelte:window on:keyup />',
    );
    const events =
      /SvelteComponent(?:Typed)?<.*?, (\{ \[evt.*?\}), \{ \[key: string\]: any \}>/u.exec(
        code,
      )![1];
    const fileName = path.resolve("no-dom.ts");
    const host = ts.createCompilerHost({});
    const getSourceFile = host.getSourceFile.bind(host);
    host.getSourceFile = (name, ...args) =>
      name === fileName
        ? ts.createSourceFile(
            name,
            `export type E = ${events}; export const e: [E["keydown"], E["touchstart"], E["focusin"], E["keyup"]] = [1, 1, 1, 1];`,
            ts.ScriptTarget.Latest,
          )
        : getSourceFile(name, ...args);
    const program = ts.createProgram({
      rootNames: [fileName],
      options: {
        strict: true,
        lib: ["lib.es2022.d.ts"],
        types: [],
        noEmit: true,
      },
      host,
    });
    assert.deepStrictEqual(
      ts
        .getPreEmitDiagnostics(program)
        .map((d) => ts.flattenDiagnosticMessageText(d.messageText, " ")),
      [],
    );
  });

  it("types those events as the global `CustomEvent` even with a local `CustomEvent` type", () => {
    const diagnostics = typeCheckConsumer(
      `<script lang="ts">type CustomEvent<T> = { mine: T }; export let value: string;</script>`,
      `type E = import("svelte").ComponentEvents<Foo>;
const good: E = { arbitrary: new CustomEvent("arbitrary") };
void good;`,
    );
    assert.deepStrictEqual(
      diagnostics.map((d) =>
        ts.flattenDiagnosticMessageText(d.messageText, " "),
      ),
      [],
    );
  });

  it("resolves a renamed reserved-word prop (`export { className as class }`) for importers", () => {
    const legacyComponent = `<script lang="ts">
  let className: string;
  export { className as class };
</script>
<div class={className}></div>`;
    // `class` resolves to `string`, so assigning a number must be a type error.
    const diagnostics = typeCheckConsumer(
      legacyComponent,
      `const c: import("svelte").ComponentProps<Foo>["class"] = 123;`,
    );
    assert.ok(
      diagnostics.some((d) => d.code === 2322),
      `expected TS2322 (number not assignable to string) for the \`class\` prop, got: ${diagnostics
        .map((d) => d.code)
        .join(", ")}`,
    );
  });

  it("accepts arbitrary extra attributes when the component reads `$$restProps`", () => {
    const legacyComponent = `<script lang="ts">
  export let value: string;
  $$restProps;
</script>
<p>{value}</p>`;
    // The open props type must accept extra attributes without a TS2353
    // excess-property error, while still typing the declared prop.
    const diagnostics = typeCheckConsumer(
      legacyComponent,
      `const props: import("svelte").ComponentProps<Foo> = { value: "x", extra: 1 };\nvoid props;`,
    );
    assert.deepStrictEqual(
      diagnostics.map((d) => d.code),
      [],
      `expected the extra attribute to be accepted, got: ${diagnostics
        .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))
        .join("; ")}`,
    );
  });

  it("still rejects a wrong-typed declared prop when props are open (`$$restProps`)", () => {
    const legacyComponent = `<script lang="ts">
  export let value: string;
  $$restProps;
</script>
<p>{value}</p>`;
    // Opening the props with an index signature must not weaken the declared prop.
    const diagnostics = typeCheckConsumer(
      legacyComponent,
      `const v: import("svelte").ComponentProps<Foo>["value"] = 123;`,
    );
    assert.ok(
      diagnostics.some((d) => d.code === 2322),
      `expected TS2322 for the wrong \`value\` type, got: ${diagnostics
        .map((d) => d.code)
        .join(", ")}`,
    );
  });
});

describeLegacyClass(
  "imported component value usage, legacy class (end-to-end type check)",
  () => {
    it("allows `new Foo(...)` on the legacy class component value", () => {
      const legacyComponent = `<script lang="ts">
  export let value: string;
</script>
<p>{value}</p>`;
      const diagnostics = typeCheckConsumer(
        legacyComponent,
        `const instance = new Foo({ target: null as any, props: { value: "x" } });\nvoid instance;`,
      );
      assert.deepStrictEqual(
        diagnostics.map((d) => d.code),
        [],
        `expected no diagnostics for new Foo(...), got: ${diagnostics
          .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))
          .join("; ")}`,
      );
    });

    it("rejects a wrong prop value passed to `new Foo({ props: … })`", () => {
      const legacyComponent = `<script lang="ts">
  export let value: string;
</script>
<p>{value}</p>`;
      // `ComponentConstructorOptions<Props>` validates `props`, so a number where
      // `value: string` is expected must error.
      const diagnostics = typeCheckConsumer(
        legacyComponent,
        `const instance = new Foo({ target: null as any, props: { value: 123 } });\nvoid instance;`,
      );
      assert.ok(
        diagnostics.some((d) => d.code === 2322 || d.code === 2769),
        `expected a prop type error from new Foo({ props: … }), got: ${diagnostics
          .map((d) => d.code)
          .join(", ")}`,
      );
    });
  },
);

// The suites above write the virtual code to `Foo.ts` and import `"./Foo"`,
// which bypasses real module resolution. The suites below exercise the actual
// importer path: a real `import Foo from "./Foo.svelte"` resolved through the
// ts.sys hook's `X.svelte.ts` companion. The program includes Svelte's real
// ambient `declare module '*.svelte'`, so these tests also prove the companion
// wins over that permissive fallback.

/**
 * Type-check a consumer `.ts` that does a real `import Foo from "./Foo.svelte"`,
 * routing the compiler host's `fileExists`/`readFile`/`getSourceFile` through a
 * freshly-patched sys object (the same patch `installTsSysHook` applies to
 * `ts.sys`). Returns the consumer's diagnostics.
 *
 * - `patch: false` skips the hook, so `./Foo.svelte` resolves to Svelte's
 *   ambient module instead: the negative control for the ambient-shadow test.
 * - `realCompanion` writes a real `Foo.svelte.ts` to disk to exercise the
 *   conflict guard.
 * - `realDeclaration` writes a real `Foo.svelte.d.ts`, as a package built with
 *   `svelte-package` ships next to its components.
 * - `template` translates the consumer as a Svelte component, exercising the
 *   actual template attribute typing rather than a handwritten props type.
 * - `componentPath`, `specifier` and `files` place the component elsewhere,
 *   import it through another specifier and add `package.json` files, to
 *   resolve it through `imports`/`exports` subpaths.
 * - `symlinks` maps a link path to the directory it points at, both relative,
 *   like a workspace package linked into `node_modules`.
 * - `compilerOptions` are added to the program's options.
 */
function realResolutionDiagnostics(
  componentSource: string,
  consumerBody: string,
  {
    patch = true,
    realCompanion,
    realDeclaration,
    template,
    componentPath = "Foo.svelte",
    specifier = "./Foo.svelte",
    files = {},
    symlinks = {},
    compilerOptions: extraCompilerOptions = {},
  }: {
    patch?: boolean;
    realCompanion?: string;
    realDeclaration?: string;
    template?: string;
    componentPath?: string;
    specifier?: string;
    files?: Record<string, string>;
    symlinks?: Record<string, string>;
    compilerOptions?: ts.CompilerOptions;
  } = {},
): ts.Diagnostic[] {
  // The real path: TypeScript resolves a linked package to it, while a
  // relative import keeps the path as given, as `/var` on macOS.
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "real-resolve-")),
  );
  try {
    const sveltePath = path.join(dir, componentPath);
    fs.mkdirSync(path.dirname(sveltePath), { recursive: true });
    fs.writeFileSync(sveltePath, componentSource, "utf-8");
    if (realCompanion !== undefined) {
      fs.writeFileSync(`${sveltePath}.ts`, realCompanion, "utf-8");
    }
    for (const [relativePath, content] of Object.entries(files)) {
      const filePath = path.join(dir, relativePath);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, content, "utf-8");
    }
    for (const [link, target] of Object.entries(symlinks)) {
      const linkPath = path.join(dir, link);
      fs.mkdirSync(path.dirname(linkPath), { recursive: true });
      fs.symlinkSync(path.join(dir, target), linkPath, "dir");
    }
    if (realDeclaration !== undefined) {
      fs.writeFileSync(`${sveltePath}.d.ts`, realDeclaration, "utf-8");
    }
    const barPath = path.join(dir, "Bar.ts");
    let consumerCode = `import Foo from ${JSON.stringify(specifier)};\n${consumerBody}\n`;
    if (template !== undefined) {
      const translated = svelteToVirtualTypeScript(
        path.join(dir, "Bar.svelte"),
        `<script lang="ts">${consumerCode}</script>${template}`,
        makeParserOptions(path.join(dir, "Bar.svelte")),
      );
      assert.notStrictEqual(translated, null);
      consumerCode = translated!;
    }
    fs.writeFileSync(barPath, consumerCode, "utf-8");

    // Base behavior is plain disk access; the hook adds interception on top.
    const sys = {
      readFile: (p: string): string | undefined => {
        try {
          return fs.readFileSync(p, "utf-8");
        } catch {
          return undefined;
        }
      },
      fileExists: (p: string): boolean => fs.existsSync(p),
      realpath: (p: string): string => {
        try {
          return fs.realpathSync.native(p);
        } catch {
          return p;
        }
      },
    };
    if (patch) {
      _resetTranslationCacheForTesting();
      _patchTsSysForTesting(sys);
      rememberParserOptions(makeParserOptions(sveltePath));
    }

    const compilerOptions: ts.CompilerOptions = {
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      // Snippets translate to block-scoped function declarations, which ES5 rejects.
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      types: [],
      baseUrl: dir,
      paths: { svelte: [svelteTypesPath] },
      ...extraCompilerOptions,
    };
    const host = ts.createCompilerHost(compilerOptions);
    host.fileExists = (p) => sys.fileExists(p);
    host.readFile = (p) => sys.readFile(p);
    host.realpath = (p) => sys.realpath(p);
    host.getSourceFile = (fileName, languageVersionOrOptions) => {
      const text = sys.readFile(fileName);
      return text === undefined
        ? undefined
        : ts.createSourceFile(fileName, text, languageVersionOrOptions);
    };

    const program = ts.createProgram([barPath], compilerOptions, host);
    const all = [
      ...program.getSemanticDiagnostics(),
      ...program.getSyntacticDiagnostics(),
    ];
    const syntheticErrors = all.filter((d) => {
      if (!d.file?.fileName.endsWith("Foo.svelte.ts") || d.start == null)
        return false;
      return d.file.statements.some((statement) => {
        if (d.start! < statement.pos || statement.end <= d.start!) return false;
        const name = ts.isVariableStatement(statement)
          ? statement.declarationList.declarations[0]?.name
          : ts.isTypeAliasDeclaration(statement)
            ? statement.name
            : undefined;
        return (
          name &&
          ts.isIdentifier(name) &&
          /^\$_(?:svelteComponent|propsProbe|legacyPropsProbe)\d+$/u.test(
            name.text,
          )
        );
      });
    });
    assert.deepStrictEqual(
      syntheticErrors.map(
        (d) =>
          `${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`,
      ),
      [],
    );
    return all.filter((d) => d.file?.fileName === barPath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("ts.sys `X.svelte.ts` companion (unit)", () => {
  beforeEach(() => {
    _resetTranslationCacheForTesting();
  });

  it("claims existence of and serves the companion for a translatable `.svelte`", () => {
    withTempSvelteFile(TS_SCRIPT, (sveltePath) => {
      const companion = `${sveltePath}.ts`;
      const sys = {
        readFile: (p: string) => fs.readFileSync(p, "utf-8"),
        fileExists: (p: string) => fs.existsSync(p),
      };
      _patchTsSysForTesting(sys);
      rememberParserOptions(makeParserOptions(sveltePath));

      assert.strictEqual(
        sys.fileExists(companion),
        true,
        "companion must appear to exist so resolution reaches readFile",
      );
      assert.match(
        sys.readFile(companion),
        /declare const \$_svelteComponent\d+:/,
        "companion read must return the component's virtual code",
      );
    });
  });

  it("does not claim a companion when there is no `.svelte` source", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-sys-hook-"));
    try {
      const companion = path.join(dir, "Missing.svelte.ts");
      const sys = {
        readFile: (p: string): string | undefined => {
          try {
            return fs.readFileSync(p, "utf-8");
          } catch {
            return undefined;
          }
        },
        fileExists: (p: string) => fs.existsSync(p),
      };
      _patchTsSysForTesting(sys);
      rememberParserOptions(
        makeParserOptions(path.join(dir, "Missing.svelte")),
      );

      assert.strictEqual(sys.fileExists(companion), false);
      assert.strictEqual(sys.readFile(companion), undefined);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stays a complete passthrough when a real `X.svelte.ts` exists (conflict guard)", () => {
    withTempSvelteFile(TS_SCRIPT, (sveltePath) => {
      const companion = `${sveltePath}.ts`;
      const realContent = "export const runesModuleMarker = 1;\n";
      fs.writeFileSync(companion, realContent, "utf-8");
      const sys = {
        readFile: (p: string) => fs.readFileSync(p, "utf-8"),
        fileExists: (p: string) => fs.existsSync(p),
      };
      _patchTsSysForTesting(sys);
      rememberParserOptions(makeParserOptions(sveltePath));

      // The collision is deliberate here, so the warning is expected.
      withoutHookWarnings(() => {
        // The real runes module must win, untouched, not the virtual code.
        assert.strictEqual(sys.fileExists(companion), true);
        assert.strictEqual(sys.readFile(companion), realContent);

        // Once the real file is gone, the virtual companion takes over.
        fs.rmSync(companion);
        assert.strictEqual(sys.fileExists(companion), true);
        assert.match(
          sys.readFile(companion),
          /declare const \$_svelteComponent\d+:/,
        );
      });
    });
  });

  it("does not claim a companion when a real `X.svelte.d.ts` exists", () => {
    withTempSvelteFile(TS_SCRIPT, (sveltePath) => {
      const companion = `${sveltePath}.ts`;
      const declaration = `${sveltePath}.d.ts`;
      fs.writeFileSync(
        declaration,
        "declare const C: number;\nexport default C;\n",
        "utf-8",
      );
      const sys = {
        readFile: (p: string): string | undefined => {
          try {
            return fs.readFileSync(p, "utf-8");
          } catch {
            return undefined;
          }
        },
        fileExists: (p: string) => fs.existsSync(p),
      };
      _patchTsSysForTesting(sys);
      rememberParserOptions(makeParserOptions(sveltePath));

      // Resolution must move on to the declaration the package wrote.
      assert.strictEqual(sys.fileExists(companion), false);
      assert.strictEqual(sys.readFile(companion), undefined);

      // Once the declaration is gone, the virtual companion takes over.
      fs.rmSync(declaration);
      assert.strictEqual(sys.fileExists(companion), true);
      assert.match(
        sys.readFile(companion)!,
        /declare const \$_svelteComponent\d+:/,
      );
    });
  });
});

describe("ts.sys companion name collision warning", () => {
  let previousVerbose = false;
  beforeEach(() => {
    // Also re-arms the once-per-process warning flag.
    _resetTranslationCacheForTesting();
    // Warnings are only printed with `=1`.
    previousVerbose = _setVerboseForTesting(true);
  });
  afterEach(() => {
    _setVerboseForTesting(previousVerbose);
  });

  it("prints nothing without `=1`", () => {
    _setVerboseForTesting(false);
    withTempSvelteFile(TS_SCRIPT, (sveltePath) => {
      const companion = `${sveltePath}.ts`;
      fs.writeFileSync(companion, "export const x = 1;\n", "utf-8");
      const sys = {
        readFile: (p: string) => fs.readFileSync(p, "utf-8"),
        fileExists: (p: string) => fs.existsSync(p),
      };
      _patchTsSysForTesting(sys);
      rememberParserOptions(makeParserOptions(sveltePath));
      const warnings = captureWarnings(() => {
        sys.fileExists(companion);
        sys.readFile(companion);
      });
      assert.deepStrictEqual(warnings, []);
      assert.strictEqual(sys.readFile(companion), "export const x = 1;\n");
    });
  });

  it("warns exactly once when a real `X.svelte.ts` shadows `X.svelte`", () => {
    withTempSvelteFile(TS_SCRIPT, (sveltePath) => {
      const companion = `${sveltePath}.ts`;
      fs.writeFileSync(companion, "export const x = 1;\n", "utf-8");
      // A second colliding pair, to prove the flag is per-process not per-file.
      const otherSvelte = path.join(path.dirname(sveltePath), "Other.svelte");
      fs.writeFileSync(otherSvelte, TS_SCRIPT, "utf-8");
      fs.writeFileSync(`${otherSvelte}.ts`, "export const y = 1;\n", "utf-8");

      const sys = {
        readFile: (p: string) => fs.readFileSync(p, "utf-8"),
        fileExists: (p: string) => fs.existsSync(p),
      };
      _patchTsSysForTesting(sys);
      rememberParserOptions(makeParserOptions(sveltePath));

      const warnings = captureWarnings(() => {
        // Several probes of both colliding pairs, through both patched methods.
        sys.fileExists(companion);
        sys.readFile(companion);
        sys.fileExists(companion);
        sys.fileExists(`${otherSvelte}.ts`);
        sys.readFile(`${otherSvelte}.ts`);
      });

      assert.strictEqual(
        warnings.length,
        1,
        `expected exactly one warning, got: ${JSON.stringify(warnings)}`,
      );
      assert.ok(
        warnings[0].includes(companion) && warnings[0].includes(sveltePath),
        `expected the colliding paths in the warning, got: ${warnings[0]}`,
      );
      assert.ok(
        warnings[0].includes("svelte/no-conflicting-module-names"),
        `expected the lint rule name in the warning, got: ${warnings[0]}`,
      );

      // The guard itself is unchanged: the real module is served untouched.
      assert.strictEqual(sys.fileExists(companion), true);
      assert.strictEqual(sys.readFile(companion), "export const x = 1;\n");
    });
  });

  it("does not warn for a `.svelte.ts` module with no `.svelte` sibling", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-sys-hook-"));
    try {
      const lone = path.join(dir, "store.svelte.ts");
      fs.writeFileSync(lone, "export const count = 1;\n", "utf-8");
      const sys = {
        readFile: (p: string) => fs.readFileSync(p, "utf-8"),
        fileExists: (p: string) => fs.existsSync(p),
      };
      _patchTsSysForTesting(sys);
      rememberParserOptions(makeParserOptions(path.join(dir, "Any.svelte")));

      const warnings = captureWarnings(() => {
        sys.fileExists(lone);
        sys.readFile(lone);
      });

      assert.deepStrictEqual(
        warnings,
        [],
        `expected no warning without a .svelte sibling, got: ${JSON.stringify(warnings)}`,
      );
      assert.strictEqual(sys.readFile(lone), "export const count = 1;\n");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describeSvelte5(
  "imported component prop types via real `.svelte` resolution (runes, e2e)",
  () => {
    const RUNES_COMPONENT = `<script lang="ts">
  let { value, count = 0 }: { value: string; count?: number } = $props();
</script>
<p>{value}{count}</p>`;

    const PROBE_COMPONENT = `<script lang="ts">
  let { value, count = 0 } = $props();
</script>
<p>{value}{count}</p>`;

    it("rejects a wrong-typed prop through a real `import Foo from './Foo.svelte'`", () => {
      const diagnostics = realResolutionDiagnostics(
        RUNES_COMPONENT,
        `const value: import("svelte").ComponentProps<typeof Foo>["value"] = 123; void value;`,
      );
      assert.ok(
        diagnostics.some((d) => d.code === 2322),
        `expected TS2322 through real resolution, got: ${diagnostics
          .map((d) => d.code)
          .join(", ")}`,
      );
    });

    it("accepts a correctly-typed prop through real resolution", () => {
      const diagnostics = realResolutionDiagnostics(
        RUNES_COMPONENT,
        `const value: import("svelte").ComponentProps<typeof Foo>["value"] = "ok"; void value;`,
      );
      assert.deepStrictEqual(
        diagnostics.map((d) => d.code),
        [],
        `expected no diagnostics, got: ${diagnostics
          .map((d) => ts.flattenDiagnosticMessageText(d.messageText, " "))
          .join("; ")}`,
      );
    });

    // The `typeof`-probe inference relies on a `const` value declaration, which
    // only survives when the companion is served as an implementation file, not
    // a declaration file.
    it("preserves un-annotated `$props()` probe inference through real resolution", () => {
      const bad = realResolutionDiagnostics(
        PROBE_COMPONENT,
        `const count: import("svelte").ComponentProps<typeof Foo>["count"] = "x"; void count;`,
      );
      assert.ok(
        bad.some((d) => d.code === 2322),
        `expected the probe-inferred number prop to reject a string, got: ${bad
          .map((d) => d.code)
          .join(", ")}`,
      );
      const good = realResolutionDiagnostics(
        PROBE_COMPONENT,
        `const count: import("svelte").ComponentProps<typeof Foo>["count"] = 1; void count;`,
      );
      assert.deepStrictEqual(
        good.map((d) => d.code),
        [],
        `expected the probe-inferred number prop to accept a number, got: ${good
          .map((d) => ts.flattenDiagnosticMessageText(d.messageText, " "))
          .join("; ")}`,
      );
    });

    it("resolves the companion, not Svelte's ambient `declare module '*.svelte'`", () => {
      // Negative control: without the hook, `./Foo.svelte` resolves to Svelte's
      // ambient module, whose props are permissive, so the import still resolves
      // (no TS2307) but a wrong-typed prop is not caught (no TS2322).
      const ambient = realResolutionDiagnostics(
        RUNES_COMPONENT,
        `const value: import("svelte").ComponentProps<typeof Foo>["value"] = 123; void value;`,
        { patch: false },
      );
      assert.ok(
        !ambient.some((d) => d.code === 2307),
        "the ambient `declare module '*.svelte'` should resolve the import",
      );
      assert.ok(
        !ambient.some((d) => d.code === 2322),
        "the ambient module's props are permissive, so no type error is expected",
      );
      // With the hook, the companion's `value: string` rejects a number, an
      // error the ambient's permissive props could never produce.
      const hooked = realResolutionDiagnostics(
        RUNES_COMPONENT,
        `const value: import("svelte").ComponentProps<typeof Foo>["value"] = 123; void value;`,
      );
      assert.ok(
        hooked.some((d) => d.code === 2322),
        `expected the companion prop type to win over the ambient, got: ${hooked
          .map((d) => d.code)
          .join(", ")}`,
      );
    });
  },
);

describe("imported component prop types via real `.svelte` resolution (legacy, e2e)", () => {
  const LEGACY_COMPONENT = `<script lang="ts">
  export let value: string;
  export let count = 0;
</script>
<p>{value}{count}</p>`;

  it("resolves legacy `export let` props through a real `.svelte` import", () => {
    // Svelte-4-style `ComponentProps<Foo>` uses `Foo` as a type, provided on
    // every version by the companion's type-side alias.
    const diagnostics = realResolutionDiagnostics(
      LEGACY_COMPONENT,
      `const value: import("svelte").ComponentProps<Foo>["value"] = 123; void value;`,
    );
    assert.ok(
      diagnostics.some((d) => d.code === 2322),
      `expected TS2322 through real resolution, got: ${diagnostics
        .map((d) => d.code)
        .join(", ")}`,
    );
  });

  it("resolves legacy `$$Events` event types through a real `.svelte` import", () => {
    const eventsComponent = `<script lang="ts">
  interface $$Events { foo: CustomEvent<number> }
  export let value: string;
</script>
<p>{value}</p>`;
    // `ComponentEvents<Foo>` uses `Foo` as a type, provided by the companion's
    // type-side alias, so it must resolve (no TS2749 "Foo refers to a value").
    const diagnostics = realResolutionDiagnostics(
      eventsComponent,
      `type E = import("svelte").ComponentEvents<Foo>;\nconst bad: E["foo"] = null as unknown as CustomEvent<string>;\nvoid bad;`,
    );
    assert.ok(
      !diagnostics.some((d) => d.code === 2749),
      "expected `Foo` to be usable as a type through real resolution (no TS2749)",
    );
    assert.ok(
      diagnostics.some((d) => d.code === 2322),
      `expected TS2322 for the wrong event detail type, got: ${diagnostics
        .map((d) => d.code)
        .join(", ")}`,
    );
  });

  it("resolves to a user-authored default export instead of the synthetic one", () => {
    const userDefault = `<script lang="ts" context="module">
  export default 42;
</script>
<script lang="ts">
  export let value: string;
</script>
<p>{value}</p>`;
    // `Foo` is the user's `export default 42` (a number), so assigning it to a
    // string must error, proving resolution reached the user's own default.
    const diagnostics = realResolutionDiagnostics(
      userDefault,
      `const s: string = Foo; void s;`,
    );
    assert.ok(
      diagnostics.some((d) => d.code === 2322),
      `expected TS2322 (number default not assignable to string), got: ${diagnostics
        .map((d) => d.code)
        .join(", ")}`,
    );
  });

  it("stays a passthrough to a real `X.svelte.ts` next to `X.svelte` (conflict guard)", () => {
    // A genuine runes module `Foo.svelte.ts` on disk must win: `Foo.real` (its
    // own export) resolves, while the synthetic virtual export never shadows it.
    const realCompanion = `const _c: { real: string } = { real: "" };\nexport default _c;\n`;
    // The collision is deliberate here, so the warning is expected.
    const ok = withoutHookWarnings(() =>
      realResolutionDiagnostics(
        LEGACY_COMPONENT,
        `const r: string = Foo.real; void r;`,
        { realCompanion },
      ),
    );
    assert.deepStrictEqual(
      ok.map((d) => d.code),
      [],
      `expected the real .svelte.ts to be used untouched, got: ${ok
        .map((d) => ts.flattenDiagnosticMessageText(d.messageText, " "))
        .join("; ")}`,
    );
    const bad = withoutHookWarnings(() =>
      realResolutionDiagnostics(
        LEGACY_COMPONENT,
        `const n: number = Foo.real; void n;`,
        { realCompanion },
      ),
    );
    assert.ok(
      bad.some((d) => d.code === 2322),
      `expected TS2322 from the real module's \`real: string\`, got: ${bad
        .map((d) => d.code)
        .join(", ")}`,
    );
  });

  it("resolves to a real `X.svelte.d.ts` next to `X.svelte` instead of the companion", () => {
    // A package built with `svelte-package` ships `Foo.svelte.d.ts`, so its
    // `shipped` export must resolve, not the synthetic component type.
    const realDeclaration = `declare const Foo: { shipped: string };\nexport default Foo;\n`;
    const ok = realResolutionDiagnostics(
      LEGACY_COMPONENT,
      `const s: string = Foo.shipped; void s;`,
      { realDeclaration },
    );
    assert.deepStrictEqual(
      ok.map((d) => d.code),
      [],
      `expected the shipped .svelte.d.ts to be used, got: ${ok
        .map((d) => ts.flattenDiagnosticMessageText(d.messageText, " "))
        .join("; ")}`,
    );
    const bad = realResolutionDiagnostics(
      LEGACY_COMPONENT,
      `const n: number = Foo.shipped; void n;`,
      { realDeclaration },
    );
    assert.ok(
      bad.some((d) => d.code === 2322),
      `expected TS2322 from the declaration's \`shipped: string\`, got: ${bad
        .map((d) => d.code)
        .join(", ")}`,
    );
  });
});

describe("ts.sys `package.json` subpath targets (unit)", () => {
  beforeEach(() => {
    _resetTranslationCacheForTesting();
  });

  /** What TypeScript reads from a `package.json` with this text, through the hook. */
  function readThroughHook(packageJsonText: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-sys-hook-"));
    try {
      const packageJsonPath = path.join(dir, "package.json");
      fs.writeFileSync(packageJsonPath, packageJsonText, "utf-8");
      const sys = { readFile: (p: string) => fs.readFileSync(p, "utf-8") };
      _patchTsSysForTesting(sys);

      // The name of the function in TypeScript that reads it to resolve a module.
      function getPackageJsonInfo() {
        return sys.readFile(packageJsonPath);
      }

      return getPackageJsonInfo();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  /** A `.svelte` target with the fallbacks the hook adds. */
  function fallback(svelteTarget: string): string[] {
    return [svelteTarget, `${svelteTarget}.ts`, `${svelteTarget}.d.ts`];
  }

  function redirect(packageJson: object): unknown {
    return JSON.parse(readThroughHook(JSON.stringify(packageJson)));
  }

  it("leaves the `package.json` that is not read to resolve a module", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-sys-hook-"));
    try {
      const packageJsonPath = path.join(dir, "package.json");
      const text = JSON.stringify({ exports: { "./W.svelte": "./W.svelte" } });
      fs.writeFileSync(packageJsonPath, text, "utf-8");
      const sys = { readFile: (p: string) => fs.readFileSync(p, "utf-8") };
      _patchTsSysForTesting(sys);
      // e.g. `import pkg from "./package.json"` with `resolveJsonModule`.
      assert.strictEqual(sys.readFile(packageJsonPath), text);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("points a `*.svelte` `exports` target at the companion", () => {
    assert.deepStrictEqual(
      redirect({
        exports: { "./*.js": "./lib/*.js", "./*.svelte": "./lib/*.svelte" },
      }),
      {
        exports: {
          "./*.js": "./lib/*.js",
          "./*.svelte": fallback("./lib/*.svelte"),
        },
      },
    );
  });

  it("adds a `*.svelte` entry next to a bare `*` `imports` pattern", () => {
    assert.deepStrictEqual(
      redirect({ imports: { "#components/*": "./src/components/*" } }),
      {
        imports: {
          "#components/*.svelte": fallback("./src/components/*.svelte"),
          "#components/*": "./src/components/*",
        },
      },
    );
  });

  it("keeps an authored `*.svelte` entry instead of adding a second one", () => {
    const authored = fallback("./ui/*.svelte");
    assert.deepStrictEqual(
      redirect({
        imports: { "#c/*": "./src/*", "#c/*.svelte": "./ui/*.svelte" },
      }),
      { imports: { "#c/*": "./src/*", "#c/*.svelte": authored } },
    );
    assert.deepStrictEqual(
      redirect({
        imports: { "#c/*.svelte": "./ui/*.svelte", "#c/*": "./src/*" },
      }),
      { imports: { "#c/*.svelte": authored, "#c/*": "./src/*" } },
    );
  });

  it("adds no `*.svelte` entry for a target with more than one `*`", () => {
    const packageJson = { imports: { "#c/*": "./src/*/*" } };
    assert.deepStrictEqual(redirect(packageJson), packageJson);
  });

  it("maps every leaf of a conditional target", () => {
    assert.deepStrictEqual(
      redirect({
        imports: { "#c/*": { types: "./src/*", default: "./dist/*" } },
      }),
      {
        imports: {
          "#c/*.svelte": {
            types: fallback("./src/*.svelte"),
            default: fallback("./dist/*.svelte"),
          },
          "#c/*": { types: "./src/*", default: "./dist/*" },
        },
      },
    );
  });

  it("leaves a conditional target alone when a leaf is not a pattern", () => {
    const packageJson = {
      imports: { "#c/*": { types: "./types/*.d.ts", default: "./src/*" } },
    };
    assert.deepStrictEqual(redirect(packageJson), packageJson);
  });

  it("rewrites a `.svelte` target under any subpath", () => {
    assert.deepStrictEqual(
      redirect({
        exports: {
          "./Foo.svelte": "./lib/Foo.svelte",
          "./Button": "./lib/Button.svelte",
          "./*": "./lib/*.svelte",
        },
      }),
      {
        exports: {
          "./Foo.svelte": fallback("./lib/Foo.svelte"),
          "./Button": fallback("./lib/Button.svelte"),
          "./*": fallback("./lib/*.svelte"),
        },
      },
    );
  });

  it("rewrites the `exports` sugar for the package root", () => {
    const index = fallback("./index.svelte");
    assert.deepStrictEqual(redirect({ exports: "./index.svelte" }), {
      exports: index,
    });
    assert.deepStrictEqual(
      redirect({
        exports: { svelte: "./index.svelte", default: "./index.svelte" },
      }),
      { exports: { svelte: index, default: index } },
    );
  });

  it("maps every entry of a fallback array", () => {
    assert.deepStrictEqual(
      redirect({
        exports: { "./*.svelte": ["./lib/*.svelte", "./src/*.svelte"] },
      }),
      {
        exports: {
          "./*.svelte": [
            ...fallback("./lib/*.svelte"),
            ...fallback("./src/*.svelte"),
          ],
        },
      },
    );
  });

  it("leaves a fallback array alone when an entry cannot be mapped", () => {
    const packageJson = { imports: { "#c/*": ["./src/*", "ui/*"] } };
    assert.deepStrictEqual(redirect(packageJson), packageJson);
  });

  // TypeScript resolves a bare target as a package import, where it appends
  // `.ts` itself, and a rewritten one would break the checker's assumption
  // that a `.ts`-resolved specifier ends with a TypeScript extension.
  it("leaves bare and parent-relative targets to TypeScript", () => {
    const packageJson = {
      imports: {
        "#ui/*": "ui/components/*",
        "#ui/Foo.svelte": "ui/components/Foo.svelte",
        "#shared/*": "../shared/*",
      },
    };
    assert.deepStrictEqual(redirect(packageJson), packageJson);
  });

  it("leaves a `types` condition for shipped declarations alone", () => {
    const packageJson = {
      exports: {
        "./*.svelte": {
          types: "./dist/*.svelte.d.ts",
          svelte: "./dist/*.svelte",
          default: "./dist/*.svelte",
        },
      },
    };
    assert.deepStrictEqual(redirect(packageJson), packageJson);
  });

  it("leaves a `package.json` without `.svelte` subpath targets byte-for-byte untouched", () => {
    for (const text of [
      JSON.stringify({ name: "pkg", main: "./index.js" }),
      JSON.stringify({ exports: "./index.js" }),
      JSON.stringify({
        exports: { import: "./index.mjs", require: "./index.cjs" },
      }),
      JSON.stringify({ exports: { "#not/an/export/*": "./src/*" } }),
      JSON.stringify({ imports: { "#a/*": "./src/*.js" } }),
      JSON.stringify({ imports: { "#a/*": null, "#a/*.svelte": null } }),
      JSON.stringify({
        imports: { "#a/*": { browser: null, default: "./src/*" } },
      }),
      JSON.stringify({ imports: { "#a/*": "./src/*.js" } }, null, 2),
      "null",
      JSON.stringify(["imports"]),
      "{ not json",
    ]) {
      assert.strictEqual(readThroughHook(text), text);
    }
  });
});

describe("imported component prop types via `package.json` subpaths (e2e)", () => {
  const COMPONENT = `<script lang="ts">
  export let value: string;
</script>
<p>{value}</p>`;
  const WRONG = `const value: import("svelte").ComponentProps<Foo>["value"] = 123; void value;`;
  const RIGHT = `const value: import("svelte").ComponentProps<Foo>["value"] = "ok"; void value;`;

  const IMPORTS = {
    componentPath: "src/components/Foo.svelte",
    specifier: "#components/Foo.svelte",
    files: {
      "package.json": JSON.stringify({
        name: "app",
        imports: { "#components/*": "./src/components/*" },
      }),
    },
  };
  const EXPORTS = {
    componentPath: "node_modules/ui/lib/Foo.svelte",
    specifier: "ui/Foo.svelte",
    files: {
      "node_modules/ui/package.json": JSON.stringify({
        name: "ui",
        exports: { "./*.svelte": "./lib/*.svelte" },
      }),
    },
  };
  // A bare `imports` target resolves as a package import, which TypeScript
  // extends with `.ts` on its own; the hook must stay out of its way.
  const BARE_IMPORTS = {
    componentPath: "node_modules/ui/components/Foo.svelte",
    specifier: "#ui/Foo.svelte",
    files: {
      "package.json": JSON.stringify({
        name: "app",
        imports: { "#ui/*": "ui/components/*" },
      }),
      "node_modules/ui/package.json": JSON.stringify({ name: "ui" }),
    },
  };
  // The specifier carries no `.svelte`, so the ambient module never matched it
  // and the import was a TS2307 before.
  const PLAIN_SUBPATH = {
    componentPath: "node_modules/ui/lib/Foo.svelte",
    specifier: "ui/Button",
    files: {
      "node_modules/ui/package.json": JSON.stringify({
        name: "ui",
        exports: { "./Button": "./lib/Foo.svelte" },
      }),
    },
  };

  function format(diagnostics: ts.Diagnostic[]): string[] {
    return diagnostics.map(
      (d) =>
        `${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`,
    );
  }

  function assertCompanionTypes(
    name: string,
    layout: Parameters<typeof realResolutionDiagnostics>[2],
  ): void {
    const bad = realResolutionDiagnostics(COMPONENT, WRONG, layout);
    assert.ok(
      bad.some((d) => d.code === 2322),
      `expected TS2322 through ${name}, got: ${format(bad).join("; ")}`,
    );
    const good = realResolutionDiagnostics(COMPONENT, RIGHT, layout);
    assert.deepStrictEqual(format(good), []);
  }

  for (const [name, layout] of [
    ["an `imports` subpath", IMPORTS],
    ["a dependency's `exports` subpath", EXPORTS],
  ] as const) {
    it(`resolves ${name} to the companion`, () => {
      assertCompanionTypes(name, layout);
    });

    it(`resolves ${name} to the ambient module without the hook`, () => {
      const ambient = realResolutionDiagnostics(COMPONENT, WRONG, {
        ...layout,
        patch: false,
      });
      assert.ok(
        !ambient.some((d) => d.code === 2307),
        "the ambient `declare module '*.svelte'` should resolve the import",
      );
      assert.ok(
        !ambient.some((d) => d.code === 2322),
        "the ambient module's props are permissive, so no type error is expected",
      );
    });
  }

  it("leaves a bare `imports` target to TypeScript, which still reaches the companion", () => {
    assertCompanionTypes("a bare `imports` target", BARE_IMPORTS);
  });

  it("resolves a `.svelte` target behind a subpath without the extension", () => {
    assertCompanionTypes("a plain subpath", PLAIN_SUBPATH);
    const unhooked = realResolutionDiagnostics(COMPONENT, WRONG, {
      ...PLAIN_SUBPATH,
      patch: false,
    });
    assert.ok(
      unhooked.some((d) => d.code === 2307),
      `expected TS2307 without the hook, got: ${format(unhooked).join("; ")}`,
    );
  });

  it("keeps a real `X.d.svelte.ts` ahead of the companion with `allowArbitraryExtensions`", () => {
    const layout = {
      ...IMPORTS,
      files: {
        ...IMPORTS.files,
        "src/components/Foo.d.svelte.ts": `declare const Foo: { declared: string };\nexport default Foo;\n`,
      },
      compilerOptions: { allowArbitraryExtensions: true },
    };
    const ok = realResolutionDiagnostics(
      COMPONENT,
      `const d: string = Foo.declared; void d;`,
      layout,
    );
    assert.deepStrictEqual(format(ok), []);
    const bad = realResolutionDiagnostics(
      COMPONENT,
      `const d: number = Foo.declared; void d;`,
      layout,
    );
    assert.ok(
      bad.some((d) => d.code === 2322),
      `expected TS2322 from the declaration file, got: ${format(bad).join("; ")}`,
    );
  });

  it("resolves to a shipped `X.svelte.d.ts` behind a subpath, as for a relative import", () => {
    // A package built with `svelte-package` ships `Foo.svelte.d.ts`, which
    // TypeScript does not probe for a `*.svelte` subpath target on its own.
    const layout = {
      ...EXPORTS,
      realDeclaration: `declare const Foo: { shipped: string };\nexport default Foo;\n`,
    };
    const ok = realResolutionDiagnostics(
      COMPONENT,
      `const s: string = Foo.shipped; void s;`,
      layout,
    );
    assert.deepStrictEqual(format(ok), []);
    const bad = realResolutionDiagnostics(
      COMPONENT,
      `const s: number = Foo.shipped; void s;`,
      layout,
    );
    assert.ok(
      bad.some((d) => d.code === 2322),
      `expected TS2322 from the declaration file, got: ${format(bad).join("; ")}`,
    );
  });

  it("resolves a workspace package linked into `node_modules` to the real companion path", () => {
    const component = `<script lang="ts" context="module">
  export class Store { #value = 0; get value() { return this.#value; } }
</script>
<script lang="ts">
  export let value: string;
</script>
<p>{value}</p>`;
    // Through the link and through the real path, \`Store\` must be one class;
    // two companion copies make its \`#private\` field incompatible.
    const diagnostics = realResolutionDiagnostics(
      component,
      `import { Store as LinkedStore } from "@org/ui/Foo.svelte";
import { Store as RealStore } from "./packages/ui/src/Foo.svelte";
const store: RealStore = new LinkedStore();
void store;`,
      {
        componentPath: "packages/ui/src/Foo.svelte",
        specifier: "@org/ui/Foo.svelte",
        files: {
          "packages/ui/package.json": JSON.stringify({
            name: "@org/ui",
            exports: { "./*.svelte": "./src/*.svelte" },
          }),
        },
        symlinks: { "node_modules/@org/ui": "packages/ui" },
      },
    );
    assert.deepStrictEqual(format(diagnostics), []);
  });

  it("stays a passthrough to a real `X.svelte.ts` behind a subpath (conflict guard)", () => {
    const realCompanion = `const _c: { real: string } = { real: "" };\nexport default _c;\n`;
    const ok = withoutHookWarnings(() =>
      realResolutionDiagnostics(
        COMPONENT,
        `const r: string = Foo.real; void r;`,
        {
          ...EXPORTS,
          realCompanion,
        },
      ),
    );
    assert.deepStrictEqual(format(ok), []);
    const bad = withoutHookWarnings(() =>
      realResolutionDiagnostics(
        COMPONENT,
        `const n: number = Foo.real; void n;`,
        {
          ...EXPORTS,
          realCompanion,
        },
      ),
    );
    assert.ok(
      bad.some((d) => d.code === 2322),
      `expected TS2322 from the real module's \`real: string\`, got: ${format(bad).join("; ")}`,
    );
  });
});

// The synthetic default export copies user source into the virtual code (a
// `$props()` default, and the props type text twice), so comments inside those
// copies must not survive restore as phantom entries.
describeSvelte5(
  "linted comments are unaffected by the synthetic export",
  () => {
    // A module-context default export suppresses the synthetic one without moving
    // anything in the instance script.
    const SUPPRESS = `\n<script module lang="ts">\n  export default 0;\n</script>`;
    const CASES: { name: string; source: string }[] = [
      {
        name: "a line comment in a default",
        source: `<script lang="ts">\n  let { a = [\n    // note\n    1,\n  ] } = $props();\n</script>`,
      },
      {
        name: "a block comment in a default",
        source: `<script lang="ts">\n  let { a = [/* note */ 1] } = $props();\n</script>`,
      },
      {
        name: "a comment in a `$props()` type annotation",
        source: `<script lang="ts">\n  let { a }: { /* note */ a: string } = $props();\n</script>`,
      },
    ];
    for (const c of CASES) {
      it(`keeps \`ast.comments\` identical for ${c.name}`, () => {
        const withExport = parseComponent(c.source);
        const withoutExport = parseComponent(c.source + SUPPRESS);
        assert.deepStrictEqual(
          dumpComments(withExport),
          dumpComments(withoutExport),
        );
        assert.strictEqual(withExport.ast.comments.length, 1);
      });
    }
  },
);

// The probe const is virtual-only, and a default referencing a local makes it
// read that local. Restore must drop both the probe's own variable and the read
// it appended, neither of which shows up in the AST body.
describeSvelte5("the props probe leaves no trace in the scope manager", () => {
  const SOURCE = `<script lang="ts">\n  const base = { a: 1 };\n  let { conf = base } = $props();\n</script>`;

  it("declares no `$_propsProbe` variable in any scope", () => {
    const { scopeManager } = parseComponent(SOURCE);
    const leaked = scopeManager.scopes
      .flatMap((scope) => scope.variables)
      .map((variable) => variable.name)
      .filter((name) => /^\$_propsProbe\d+$/u.test(name));
    assert.deepStrictEqual(leaked, []);
  });

  it("appends no dangling reference to the user variable the default reads", () => {
    const { scopeManager } = parseComponent(SOURCE);
    const base = scopeManager.scopes
      .flatMap((scope) => scope.variables)
      .find((variable) => variable.name === "base");
    assert.ok(base, "expected a `base` variable");
    for (const reference of base.references) {
      const [start, end] = reference.identifier.range!;
      assert.strictEqual(
        SOURCE.slice(start, end),
        "base",
        `reference at ${start}-${end} does not span the real \`base\` identifier`,
      );
    }
  });
});

// Positive assignments and @ts-expect-error together reject both accidentally
// permissive (`any`) and accidentally uninhabitable recovered prop types.
describe("component export adversarial regressions", () => {
  function check(source: string, body: string): void {
    const diagnostics = realResolutionDiagnostics(source, body);
    assert.deepStrictEqual(
      diagnostics.map(
        (d) =>
          `${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`,
      ),
      [],
    );
  }

  it("keeps template-only $$restProps references open", () => {
    check(
      `<script lang="ts">export let value: string;</script><div {...$$restProps}>{value}</div>`,
      `
      type P = import("svelte").ComponentProps<Foo>;
      const good: P = { value: "ok", title: "extra" };
      // @ts-expect-error declared props remain checked
      const bad: P = { value: 123 };
      void good; void bad;
    `,
    );
  });

  it("handles string-literal renamed props", () => {
    check(
      `<script lang="ts">let value: string; export { value as "data-value" };</script>`,
      `
      type P = import("svelte").ComponentProps<Foo>;
      const good: P = { "data-value": "ok" };
      // @ts-expect-error renamed prop has a string type
      const bad: P = { "data-value": 123 };
      void good; void bad;
    `,
    );
  });

  it("does not duplicate a string-literal default re-export", () => {
    const code = translate(
      `<script lang="ts" context="module">const value = 42; export { value as "default" };</script>`,
    );
    assert.ok(!code.includes("$_svelteComponent"));
  });

  for (const declaration of [
    "export type { hidden }",
    "export { type hidden }",
  ]) {
    it(`ignores type-only exports of local let bindings: ${declaration}`, () => {
      check(
        `<script lang="ts">let hidden = 1; ${declaration}; export let value: string;</script>`,
        `
      type P = import("svelte").ComponentProps<Foo>;
      const good: P = { value: "ok" };
      // @ts-expect-error type exports are not props
      const bad: P = { value: "ok", hidden: 1 };
      void good; void bad;
    `,
      );
    });
  }

  it("does not resolve fallback helpers to user types", () => {
    check(
      `<script lang="ts">type Record = never; export let value: string;</script>`,
      `
      type E = import("svelte").ComponentEvents<Foo>;
      const good: E = { arbitrary: new CustomEvent("arbitrary") };
      void good;
    `,
    );
  });

  it("does not narrow inferred legacy boolean props to their current value", () => {
    check(
      `<script lang="ts">export let enabled = true;</script>`,
      `
      type P = import("svelte").ComponentProps<Foo>;
      const good: P = { enabled: false };
      // @ts-expect-error a boolean prop excludes strings
      const bad: P = { enabled: "wrong" };
      void good; void bad;
    `,
    );
  });

  it("reads exported legacy props, events and slots type declarations", () => {
    check(
      `<script lang="ts">
      export interface $$Props { value: string; extra?: number }
      export interface $$Events { update: CustomEvent<number> }
      export type $$Slots = { default: { item: number } };
      export let value: string;
    </script>`,
      `
      type E = import("svelte").ComponentEvents<Foo>;
      type S = Foo["$$slot_def"]["default"];
      const props: import("svelte").ComponentProps<Foo> = { value: "ok", extra: 1 };
      void props;
      const good: E["update"] = new CustomEvent<number>("update");
      const slot: S = { item: 1 };
      // @ts-expect-error event detail must be a number
      const bad: E["update"] = new CustomEvent<string>("update");
      // @ts-expect-error slot prop must be a number
      const badSlot: S = { item: "wrong" };
      void good; void slot; void bad; void badSlot;
    `,
    );
  });

  describeSvelte5("runes", () => {
    it("uses the declared prop annotation before initializer casts", () => {
      check(
        `<script lang="ts">let { value }: { value: string | number } = $props() as { value: string };</script>`,
        `
        type P = import("svelte").ComponentProps<typeof Foo>;
        const good: P = { value: 1 };
        // @ts-expect-error annotation excludes boolean
        const bad: P = { value: true };
        void good; void bad;
      `,
      );
    });

    it("does not resolve Partial to a user type", () => {
      check(
        `<script lang="ts">type Partial<T> = never; let { count = 0 } = $props();</script>`,
        `
        type P = import("svelte").ComponentProps<typeof Foo>;
        const good: P = { count: 1 };
        const omitted: P = {};
        // @ts-expect-error inferred number excludes string
        const bad: P = { count: "wrong" };
        void good; void omitted; void bad;
      `,
      );
    });

    it("preserves explicit bindable type arguments", () => {
      check(
        `<script lang="ts">let { value = $bindable<string>() } = $props();</script>`,
        `
        type P = import("svelte").ComponentProps<typeof Foo>;
        const good: P = { value: "ok" };
        const omitted: P = {};
        // @ts-expect-error explicit string type excludes numbers
        const bad: P = { value: 123 };
        void good; void omitted; void bad;
      `,
      );
    });

    for (const fallback of ["", "null", "[]", "undefined"]) {
      it(`widens a bindable ${fallback || "absent"} fallback`, () => {
        check(
          `<script lang="ts">let { value = $bindable(${fallback}) } = $props();</script>`,
          `
          type P = import("svelte").ComponentProps<typeof Foo>;
          const good: P = { value: [1] };
          const omitted: P = {};
          void good; void omitted;
        `,
        );
      });
    }
  });
});

// Both the default and `=1` install the hook at import. `=1` only adds warnings.
for (const hookFlag of [undefined, "1"]) {
  describe(`public parser API with the hook (${hookFlag === undefined ? "default" : "=1"})`, () => {
    it("resolves imported types before and after the first Svelte parse", () => {
      // Isolate the permanent ts.sys patch and TypeScript program caches from the
      // unit suites. This exercises the real typescript-eslint host, not a mock.
      const child = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx/esm",
          "--input-type=module",
          "-e",
          `
      import assert from "node:assert/strict";
      import fs from "node:fs";
      import os from "node:os";
      import path from "node:path";
      import * as tsParser from "@typescript-eslint/parser";
      import * as parser from ${JSON.stringify(new URL("../../src/index.ts", import.meta.url).href)};
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "component-public-api-"));
      try {
        const component = '<script context="module" lang="ts">export type Named = { text: string };</script><script lang="ts">export let count: number;</script>';
        const consumer = 'import Foo, { type Named } from "./Foo.svelte"; import type { ComponentProps } from "svelte"; let count: ComponentProps<Foo>["count"]; let text: Named["text"];';
        fs.writeFileSync(path.join(dir, "Foo.svelte"), component);
        fs.writeFileSync(path.join(dir, "consumer.ts"), consumer);
        fs.writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: {
          strict: true, module: "ESNext", moduleResolution: "Bundler", types: [],
          paths: { svelte: [${JSON.stringify(svelteTypesPath)}] },
        }, include: ["./**/*"] }));
        const options = { filePath: path.join(dir, "consumer.ts"), project: path.join(dir, "tsconfig.json"), extraFileExtensions: [".svelte"], loc: true, range: true };
        function check() {
          const result = tsParser.parseForESLint(consumer, options);
          const checker = result.services.program.getTypeChecker();
          const types = result.ast.body.filter(node => node.type === "VariableDeclaration").map(node => {
            const tsNode = result.services.esTreeNodeToTSNodeMap.get(node.declarations[0].id);
            return checker.typeToString(checker.getTypeAtLocation(tsNode));
          });
          assert.deepEqual(types, ["number", "string"]);
        }
        check();
        parser.parseForESLint(component, { ...options, filePath: path.join(dir, "Foo.svelte"), parser: tsParser });
        check();
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    `,
        ],
        {
          encoding: "utf8",
          timeout: 30000,
          env: childEnv(hookFlag),
        },
      );
      assert.strictEqual(child.status, 0, child.stdout + child.stderr);
      assert.ifError(child.error);
    });

    // `projects` adds a tsconfig that does not hold the component. Its program
    // must not be built, as that rebuilt every program for each refresh.
    // `linked` imports the component from a workspace package linked into
    // `node_modules`, which must refresh the same as a relative import.
    const refreshCases = ["project", "projects", "projectService"].flatMap(
      (mode) => [false, true].map((linked) => [mode, linked] as const),
    );
    for (const [mode, linked] of refreshCases) {
      it(`refreshes the component and its importers after an edit, saved or not (${mode}${linked ? ", linked package" : ""})`, () => {
        const child = spawnSync(
          process.execPath,
          [
            "--import",
            "tsx/esm",
            "--input-type=module",
            "-e",
            `
      import assert from "node:assert/strict";
      import fs from "node:fs";
      import os from "node:os";
      import path from "node:path";
      import ts from "typescript";
      import * as tsParser from "@typescript-eslint/parser";
      import * as parser from ${JSON.stringify(new URL("../../src/index.ts", import.meta.url).href)};
      // Parentheses, as in a folder copied by Finder or Explorer. typescript-eslint
      // reads them in a \`project\` path as a glob.
      const dir = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "component-refresh-"))), "app (copy)");
      fs.mkdirSync(dir);
      try {
        const linked = ${JSON.stringify(linked)};
        const componentDir = linked ? path.join(dir, "packages", "ui", "src") : dir;
        const componentPath = path.join(componentDir, "Foo.svelte");
        fs.mkdirSync(componentDir, { recursive: true });
        if (linked) {
          fs.writeFileSync(path.join(dir, "packages", "ui", "package.json"), JSON.stringify({ name: "@org/ui", exports: { "./*.svelte": "./src/*.svelte" } }));
          fs.mkdirSync(path.join(dir, "node_modules", "@org"), { recursive: true });
          fs.symlinkSync(path.join(dir, "packages", "ui"), path.join(dir, "node_modules", "@org", "ui"), "dir");
        }
        const specifier = linked ? "@org/ui/Foo.svelte" : "./Foo.svelte";
        const consumer = 'import Foo from "' + specifier + '"; import type { ComponentProps } from "svelte"; let count: ComponentProps<Foo>["count"];';
        // The component imports itself, so its own rules read the companion too.
        const component = (type) => '<script lang="ts">import type Foo from "./Foo.svelte"; import type { ComponentProps } from "svelte"; let self: ComponentProps<Foo>["count"]; export let count: ' + type + ';</script>';
        fs.writeFileSync(componentPath, component("number"));
        fs.writeFileSync(path.join(dir, "consumer.ts"), consumer);
        fs.writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: {
          strict: true, module: "ESNext", moduleResolution: "Bundler", types: [],
          paths: { svelte: [${JSON.stringify(svelteTypesPath)}] },
        }, include: ["./**/*"] }));
        // An editor keeps one long-lived process. Keep CI=true from switching
        // typescript-eslint to single-run mode, which assumes files never change.
        const options = { filePath: path.join(dir, "consumer.ts"), extraFileExtensions: [".svelte"], loc: true, range: true, tsconfigRootDir: dir, disallowAutomaticSingleRunInference: true };
        const otherConfig = path.join(dir, "other", "tsconfig.json");
        fs.mkdirSync(path.dirname(otherConfig));
        fs.writeFileSync(otherConfig, JSON.stringify({ include: ["./**/*.ts"] }));
        fs.writeFileSync(path.join(dir, "other", "x.ts"), "export const x = 1;");
        let otherConfigReads = 0;
        const readFile = ts.sys.readFile;
        ts.sys.readFile = (file, encoding) => {
          if (path.resolve(file).toLowerCase() === otherConfig.toLowerCase()) otherConfigReads++;
          return readFile(file, encoding);
        };
        if (${JSON.stringify(mode)} === "project") options.project = "./tsconfig.json";
        else if (${JSON.stringify(mode)} === "projects") options.project = ["./tsconfig.json", "./other/tsconfig.json"];
        else options.projectService = true;
        function countType() {
          const result = tsParser.parseForESLint(consumer, options);
          const checker = result.services.program.getTypeChecker();
          const tsNode = result.services.esTreeNodeToTSNodeMap.get(result.ast.body[2].declarations[0].id);
          return checker.typeToString(checker.getTypeAtLocation(tsNode));
        }
        function selfType(source) {
          const result = parser.parseForESLint(source, { ...options, filePath: componentPath, parser: tsParser });
          const checker = result.services.program.getTypeChecker();
          const script = result.ast.body.find(node => node.type === "SvelteScriptElement");
          const id = script.body.find(node => node.type === "VariableDeclaration").declarations[0].id;
          return checker.typeToString(checker.getTypeAtLocation(result.services.esTreeNodeToTSNodeMap.get(id)));
        }
        assert.equal(countType(), "number");
        // An editor lints the component when it opens it. The refresh after the
        // edit then knows which tsconfig holds the companion.
        if (${JSON.stringify(mode)} === "projects") assert.equal(selfType(component("number")), "number");
        const edited = component("string");
        fs.writeFileSync(componentPath, edited);
        const future = Date.now() / 1000 + 10;
        fs.utimesSync(componentPath, future, future);
        assert.equal(selfType(edited), "string");
        assert.equal(countType(), "string");
        // Like a linted .ts file, an unsaved buffer reaches importers too.
        assert.equal(selfType(component("boolean")), "boolean");
        assert.equal(countType(), "boolean");
        assert.equal(otherConfigReads, 0);
      } finally {
        fs.rmSync(path.dirname(dir), { recursive: true, force: true });
      }
    `,
          ],
          {
            encoding: "utf8",
            timeout: 30000,
            env: childEnv(hookFlag),
          },
        );
        assert.strictEqual(child.status, 0, child.stdout + child.stderr);
        assert.ifError(child.error);
      });
    }

    it("updates importers in a tsconfig that holds no linted component after an unsaved edit", () => {
      const child = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx/esm",
          "--input-type=module",
          "-e",
          `
      import assert from "node:assert/strict";
      import fs from "node:fs";
      import os from "node:os";
      import path from "node:path";
      import * as tsParser from "@typescript-eslint/parser";
      import * as parser from ${JSON.stringify(new URL("../../src/index.ts", import.meta.url).href)};
      const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "companion-other-program-")));
      try {
        // An upper-case name, so a case-insensitive file system gets the path lower-cased.
        const componentPath = path.join(dir, "Comp.svelte");
        const component = (type) => '<script context="module" lang="ts">export const count: ' + type + ' = null!;</script>{count}';
        fs.writeFileSync(componentPath, component("number"));
        const compilerOptions = { strict: true, module: "ESNext", moduleResolution: "Bundler", types: [], paths: { svelte: [${JSON.stringify(svelteTypesPath)}] } };
        fs.writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions, include: ["./*.svelte", "./*.ts"] }));
        fs.writeFileSync(path.join(dir, "main.ts"), 'import { count } from "./Comp.svelte"; export const m = count;');
        // Only .ts files, so no component parse returns this program.
        fs.mkdirSync(path.join(dir, "test"));
        fs.writeFileSync(path.join(dir, "test", "tsconfig.json"), JSON.stringify({ compilerOptions, include: ["./*.ts"] }));
        const testCode = 'import { count } from "../Comp.svelte"; export const c = count;';
        fs.writeFileSync(path.join(dir, "test", "a.test.ts"), testCode);
        const options = { extraFileExtensions: [".svelte"], loc: true, range: true, tsconfigRootDir: dir, disallowAutomaticSingleRunInference: true, project: ["./tsconfig.json", "./test/tsconfig.json"] };
        function testType() {
          const result = tsParser.parseForESLint(testCode, { ...options, filePath: path.join(dir, "test", "a.test.ts") });
          const id = result.ast.body[1].declaration.declarations[0].id;
          const checker = result.services.program.getTypeChecker();
          return checker.typeToString(checker.getTypeAtLocation(result.services.esTreeNodeToTSNodeMap.get(id)));
        }
        assert.equal(testType(), "number");
        parser.parseForESLint(component("number"), { ...options, parser: tsParser, filePath: componentPath });
        for (const type of ["string", "boolean"]) {
          parser.parseForESLint(component(type), { ...options, parser: tsParser, filePath: componentPath });
          assert.equal(testType(), type);
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    `,
        ],
        {
          encoding: "utf8",
          timeout: 30000,
          env: childEnv(hookFlag),
        },
      );
      assert.strictEqual(child.status, 0, child.stdout + child.stderr);
      assert.ifError(child.error);
    });

    it("refreshes a companion when another reader got a different code", () => {
      const child = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx/esm",
          "--input-type=module",
          "-e",
          `
      import assert from "node:assert/strict";
      import fs from "node:fs";
      import os from "node:os";
      import path from "node:path";
      import * as tsParser from "@typescript-eslint/parser";
      import * as parser from ${JSON.stringify(new URL("../../src/index.ts", import.meta.url).href)};
      const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "companion-readers-")));
      try {
        const componentPath = path.join(dir, "Foo.svelte");
        const consumer = 'import Foo from "./Foo.svelte"; import type { ComponentProps } from "svelte"; let count: ComponentProps<Foo>["count"];';
        const component = (type) => '<script lang="ts">export let count: ' + type + ';</script>';
        fs.writeFileSync(componentPath, component("number"));
        fs.writeFileSync(path.join(dir, "consumer.ts"), consumer);
        fs.writeFileSync(path.join(dir, "consumer2.ts"), consumer);
        fs.writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: {
          strict: true, module: "ESNext", moduleResolution: "Bundler", types: [],
          paths: { svelte: [${JSON.stringify(svelteTypesPath)}] },
        }, include: ["./**/*"] }));
        const base = { extraFileExtensions: [".svelte"], loc: true, range: true, tsconfigRootDir: dir, disallowAutomaticSingleRunInference: true };
        const project = { ...base, project: path.join(dir, "tsconfig.json") };
        const service = { ...base, projectService: true };
        function countType(file, options) {
          const result = tsParser.parseForESLint(consumer, { ...options, filePath: path.join(dir, file) });
          const checker = result.services.program.getTypeChecker();
          return checker.typeToString(checker.getTypeAtLocation(result.services.esTreeNodeToTSNodeMap.get(result.ast.body[2].declarations[0].id)));
        }
        function lint(source) {
          parser.parseForESLint(source, { ...project, filePath: componentPath, parser: tsParser });
        }
        assert.equal(countType("consumer.ts", project), "number");
        lint(component("number"));
        fs.writeFileSync(componentPath, component("string"));
        const future = Date.now() / 1000 + 10;
        fs.utimesSync(componentPath, future, future);
        // The project service reads the new code, while the program still has the old one.
        assert.equal(countType("consumer2.ts", service), "string");
        lint(component("string"));
        assert.equal(countType("consumer.ts", project), "string");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    `,
        ],
        {
          encoding: "utf8",
          timeout: 30000,
          env: childEnv(hookFlag),
        },
      );
      assert.strictEqual(child.status, 0, child.stdout + child.stderr);
      assert.ifError(child.error);
    });

    it("refreshes importers when the component is linted with a relative path", () => {
      const child = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx/esm",
          "--input-type=module",
          "-e",
          `
      import assert from "node:assert/strict";
      import fs from "node:fs";
      import os from "node:os";
      import path from "node:path";
      import * as tsParser from "@typescript-eslint/parser";
      import * as parser from ${JSON.stringify(new URL("../../src/index.ts", import.meta.url).href)};
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "companion-relative-")));
      const cwd = process.cwd();
      try {
        // The tsconfig is in a subfolder of \`tsconfigRootDir\`, which a relative path resolves against.
        const dir = path.join(root, "src");
        fs.mkdirSync(dir);
        const consumer = 'import Foo from "./Foo.svelte"; import type { ComponentProps } from "svelte"; let count: ComponentProps<Foo>["count"];';
        const component = (type) => '<script lang="ts">export let count: ' + type + ';</script>';
        fs.writeFileSync(path.join(dir, "Foo.svelte"), component("number"));
        fs.writeFileSync(path.join(dir, "consumer.ts"), consumer);
        fs.writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: {
          strict: true, module: "ESNext", moduleResolution: "Bundler", types: [],
          paths: { svelte: [${JSON.stringify(svelteTypesPath)}] },
        }, include: ["./**/*"] }));
        const options = { extraFileExtensions: [".svelte"], loc: true, range: true, tsconfigRootDir: root, project: "./src/tsconfig.json", disallowAutomaticSingleRunInference: true };
        process.chdir(root);
        function countType() {
          const result = tsParser.parseForESLint(consumer, { ...options, filePath: path.join(dir, "consumer.ts") });
          const checker = result.services.program.getTypeChecker();
          return checker.typeToString(checker.getTypeAtLocation(result.services.esTreeNodeToTSNodeMap.get(result.ast.body[2].declarations[0].id)));
        }
        function lint(source) {
          parser.parseForESLint(source, { ...options, filePath: "src/Foo.svelte", parser: tsParser });
        }
        assert.equal(countType(), "number");
        lint(component("number"));
        for (const type of ["string", "boolean"]) {
          lint(component(type));
          assert.equal(countType(), type);
        }
      } finally {
        process.chdir(cwd);
        fs.rmSync(root, { recursive: true, force: true });
      }
    `,
        ],
        {
          encoding: "utf8",
          timeout: 30000,
          env: childEnv(hookFlag),
        },
      );
      assert.strictEqual(child.status, 0, child.stdout + child.stderr);
      assert.ifError(child.error);
    });

    it("does not retry a refresh that found no program for the same code", () => {
      const child = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx/esm",
          "--input-type=module",
          "-e",
          `
      import assert from "node:assert/strict";
      import fs from "node:fs";
      import os from "node:os";
      import path from "node:path";
      import * as tsParser from "@typescript-eslint/parser";
      import * as parser from ${JSON.stringify(new URL("../../src/index.ts", import.meta.url).href)};
      const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "companion-retry-")));
      try {
        const compilerOptions = { strict: true, module: "ESNext", moduleResolution: "Bundler", types: [] };
        const component = (type) => '<script context="module" lang="ts">export const count: ' + type + ' = null!;</script>{count}';
        const componentPath = path.join(dir, "Foo.svelte");
        fs.writeFileSync(componentPath, component("number"));
        fs.writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions, include: ["./*.svelte"] }));
        // Only the test tsconfig, which the component's \`project\` does not list, imports the component.
        fs.mkdirSync(path.join(dir, "test"));
        fs.writeFileSync(path.join(dir, "test", "tsconfig.json"), JSON.stringify({ compilerOptions, include: ["./*.ts"] }));
        const testCode = 'import { count } from "../Foo.svelte"; export const m = count;';
        fs.writeFileSync(path.join(dir, "test", "a.ts"), testCode);
        const base = { extraFileExtensions: [".svelte"], loc: true, range: true, tsconfigRootDir: dir, disallowAutomaticSingleRunInference: true };
        function testType() {
          const result = tsParser.parseForESLint(testCode, { ...base, filePath: path.join(dir, "test", "a.ts"), project: ["./test/tsconfig.json"] });
          const checker = result.services.program.getTypeChecker();
          return checker.typeToString(checker.getTypeAtLocation(result.services.esTreeNodeToTSNodeMap.get(result.ast.body[1].declaration.declarations[0].id)));
        }
        let companionParses = 0;
        const countingParser = { ...tsParser, parseForESLint(code, options) {
          if (options.filePath.endsWith(".svelte.ts")) companionParses++;
          return tsParser.parseForESLint(code, options);
        } };
        function lint(source) {
          const before = companionParses;
          parser.parseForESLint(source, { ...base, filePath: componentPath, project: ["./tsconfig.json"], parser: countingParser });
          return companionParses - before;
        }
        assert.equal(testType(), "number");
        lint(component("number"));
        // The refresh throws, as no tsconfig in \`project\` holds the companion,
        // but the importer still gets the new code.
        assert.equal(lint(component("string")), 1);
        assert.equal(testType(), "string");
        assert.equal(lint(component("string")), 0);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    `,
        ],
        {
          encoding: "utf8",
          timeout: 30000,
          env: childEnv(hookFlag),
        },
      );
      assert.strictEqual(child.status, 0, child.stdout + child.stderr);
      assert.ifError(child.error);
    });

    it("does not refresh a companion whose code TypeScript already has", () => {
      const child = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx/esm",
          "--input-type=module",
          "-e",
          `
      import assert from "node:assert/strict";
      import fs from "node:fs";
      import os from "node:os";
      import path from "node:path";
      import ts from "typescript";
      import * as tsParser from "@typescript-eslint/parser";
      import * as parser from ${JSON.stringify(new URL("../../src/index.ts", import.meta.url).href)};
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "companion-unchanged-"));
      try {
        const parent = '<script lang="ts">import Child from "./Child.svelte";</script><Child count={1} />';
        const child = '<script lang="ts">let { count }: { count: number } = $props();</script>{count}';
        fs.writeFileSync(path.join(dir, "Parent.svelte"), parent);
        fs.writeFileSync(path.join(dir, "Child.svelte"), child);
        fs.writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: {
          strict: true, module: "ESNext", moduleResolution: "Bundler", types: [],
          paths: { svelte: [${JSON.stringify(svelteTypesPath)}] },
        }, include: ["./*.svelte"] }));
        // A tsconfig that does not hold the components, like a test tsconfig.
        const otherConfig = path.join(dir, "other", "tsconfig.json");
        fs.mkdirSync(path.dirname(otherConfig));
        fs.writeFileSync(otherConfig, JSON.stringify({ include: ["./**/*.ts"] }));
        fs.writeFileSync(path.join(dir, "other", "x.ts"), "export const x = 1;");
        let otherConfigReads = 0;
        const readFile = ts.sys.readFile;
        ts.sys.readFile = (file, encoding) => {
          if (path.resolve(file).toLowerCase() === otherConfig.toLowerCase()) otherConfigReads++;
          return readFile(file, encoding);
        };
        // Count the refreshes, which parse the companion path.
        let companionParses = 0;
        const countingParser = { ...tsParser, parseForESLint(code, options) {
          if (options.filePath.endsWith(".svelte.ts")) companionParses++;
          return tsParser.parseForESLint(code, options);
        } };
        const options = { extraFileExtensions: [".svelte"], loc: true, range: true, tsconfigRootDir: dir, parser: countingParser, project: ["./tsconfig.json", "./other/tsconfig.json"] };
        // Parsing the parent makes TypeScript read the child's companion.
        parser.parseForESLint(parent, { ...options, filePath: path.join(dir, "Parent.svelte") });
        parser.parseForESLint(child, { ...options, filePath: path.join(dir, "Child.svelte") });
        assert.equal(companionParses, 0);
        assert.equal(otherConfigReads, 0);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    `,
        ],
        {
          encoding: "utf8",
          timeout: 30000,
          env: childEnv(hookFlag),
        },
      );
      assert.strictEqual(child.status, 0, child.stdout + child.stderr);
      assert.ifError(child.error);
    });

    // typescript-eslint-parser-for-extra-files translates `.svelte` imports with
    // svelte2tsx, which also gives event and slot types. The companion must not
    // take their place, even after typescript-eslint read it and the component
    // changed since.
    const extraFilesCases = [
      { name: "after typescript-eslint read the companion", mixed: true },
      { name: "when only that parser is used", mixed: false },
      // As under `--frozen-intrinsics`.
      {
        name: "with read-only stack trace settings",
        mixed: true,
        frozen: true,
      },
    ];
    for (const { name, mixed, frozen } of extraFilesCases) {
      it(`leaves \`.svelte\` imports to typescript-eslint-parser-for-extra-files ${name}`, () => {
        const child = spawnSync(
          process.execPath,
          [
            "--import",
            "tsx/esm",
            "--input-type=module",
            "-e",
            `
      import assert from "node:assert/strict";
      import fs from "node:fs";
      import os from "node:os";
      import path from "node:path";
      import * as tsParser from "@typescript-eslint/parser";
      import * as extraFilesParser from "typescript-eslint-parser-for-extra-files";
      import * as parser from ${JSON.stringify(new URL("../../src/index.ts", import.meta.url).href)};
      if (${JSON.stringify(Boolean(frozen))}) for (const key of ["stackTraceLimit", "prepareStackTrace"]) Object.defineProperty(Error, key, { value: Error[key], writable: false });
      // Every file the parser is asked to parse. The companion has nothing to
      // refresh in its programs.
      const parsed = [];
      const spy = { ...extraFilesParser, parseForESLint(code, options) {
        parsed.push(path.basename(options?.filePath ?? ""));
        return extraFilesParser.parseForESLint(code, options);
      } };
      const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "companion-extra-files-")));
      try {
        // svelte2tsx output references \`svelte2tsx/svelte-shims\`, resolved from here.
        fs.symlinkSync(${JSON.stringify(path.resolve("node_modules"))}, path.join(dir, "node_modules"), "dir");
        const component = (detail) => "<script lang=\\"ts\\">import { createEventDispatcher } from 'svelte'; const emit = createEventDispatcher<{ foo: " + detail + " }>(); emit('foo', null!);</script>";
        fs.writeFileSync(path.join(dir, "Foo.svelte"), component("number"));
        const bar = '<script lang="ts">import Foo from "./Foo.svelte";</script><Foo on:foo={(e) => e.detail} />';
        fs.writeFileSync(path.join(dir, "Bar.svelte"), bar);
        const consumer = 'import Foo from "./Foo.svelte"; export { Foo };';
        fs.writeFileSync(path.join(dir, "a.ts"), consumer);
        fs.writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: {
          strict: true, module: "ESNext", moduleResolution: "Bundler",
          paths: { svelte: [${JSON.stringify(svelteTypesPath)}] },
        }, include: ["./*"] }));
        const options = { project: path.join(dir, "tsconfig.json"), extraFileExtensions: [".svelte"], disallowAutomaticSingleRunInference: true };
        // typescript-eslint reads the companion, as when it lints the .ts files.
        if (${JSON.stringify(mixed)}) tsParser.parseForESLint(consumer, { ...options, filePath: path.join(dir, "a.ts") });
        // An unsaved edit, so the companion typescript-eslint holds is stale.
        parser.parseForESLint(component("string"), { ...options, filePath: path.join(dir, "Foo.svelte"), parser: spy });
        const result = parser.parseForESLint(bar, { ...options, filePath: path.join(dir, "Bar.svelte"), parser: spy });
        const program = result.services.program;
        assert.deepEqual(program.getSourceFiles().map((f) => path.basename(f.fileName)).filter((f) => f === "Foo.svelte.ts"), []);
        assert.deepEqual(parsed.filter((f) => f.endsWith(".svelte.ts")), []);
        const script = result.ast.body.find((node) => node.type === "SvelteScriptElement");
        const local = script.body[0].specifiers[0].local;
        const checker = program.getTypeChecker();
        // The import resolves to svelte2tsx's translation, whose shape differs
        // between Svelte versions.
        const symbol = checker.getAliasedSymbol(checker.getSymbolAtLocation(result.services.esTreeNodeToTSNodeMap.get(local)));
        assert.equal(path.basename(symbol.declarations[0].getSourceFile().fileName), "Foo.svelte.tsx");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    `,
          ],
          {
            encoding: "utf8",
            timeout: 30000,
            env: childEnv(hookFlag),
          },
        );
        assert.strictEqual(child.status, 0, child.stdout + child.stderr);
        assert.ifError(child.error);
        // TypeScript did read the components through the hook, which left them
        // to that parser. The exit-time check must not say it never did.
        assert.doesNotMatch(child.stderr, /WARNING/u);
      });
    }
  });
}

describe("typescript-eslint-parser-for-extra-files with the hook", () => {
  /** Runs `body` with the hook in a subprocess, in a folder that has a `tsconfig.json`. */
  function runWithExtraFiles(body: string) {
    const child = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx/esm",
        "--input-type=module",
        "-e",
        `
      import assert from "node:assert/strict";
      import fs from "node:fs";
      import os from "node:os";
      import path from "node:path";
      import { pathToFileURL } from "node:url";
      import ts from "typescript";
      import * as parser from ${JSON.stringify(new URL("../../src/index.ts", import.meta.url).href)};
      let extra = await import("typescript-eslint-parser-for-extra-files");
      const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "extra-files-")));
      const modules = ${JSON.stringify(path.resolve("node_modules"))};
      const write = (name, text) => {
        fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        fs.writeFileSync(path.join(dir, name), text);
      };
      const moduleOf = (type) => "<script " + ${JSON.stringify(svelteVersion.gte(5) ? "module" : 'context="module"')} + ' lang="ts">export const count: ' + type + " = null!;</script>";
      let options = { project: path.join(dir, "tsconfig.json"), tsconfigRootDir: dir, extraFileExtensions: [".svelte"], disallowAutomaticSingleRunInference: true };
      const parse = (name, code) => parser.parseForESLint(code ?? fs.readFileSync(path.join(dir, name), "utf8"), { ...options, filePath: path.join(dir, name), parser: extra });
      /** The type of \`x\` in app.ts. */
      const typeOfX = () => {
        const result = extra.parseForESLint(fs.readFileSync(path.join(dir, "app.ts"), "utf8"), { ...options, filePath: path.join(dir, "app.ts") });
        const checker = result.services.program.getTypeChecker();
        const id = result.ast.body.at(-1).declaration.declarations[0].id;
        return checker.typeToString(checker.getTypeAtLocation(result.services.esTreeNodeToTSNodeMap.get(id)));
      };
      const filesOf = (result) => result.services.program.getSourceFiles().map((f) => path.basename(f.fileName).toLowerCase()).filter((f) => f.startsWith("foo.svelte."));
      try {
        // svelte2tsx output references \`svelte2tsx/svelte-shims\`, resolved from here.
        fs.symlinkSync(modules, path.join(dir, "node_modules"), "dir");
        write("tsconfig.json", JSON.stringify({ compilerOptions: {
          strict: true, allowJs: true, module: "ESNext", moduleResolution: "Bundler",
          paths: { svelte: [${JSON.stringify(svelteTypesPath)}] },
        }, include: ["./*"] }));
        ${body}
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    `,
      ],
      {
        encoding: "utf8",
        timeout: 30000,
        env: {
          // eslint-disable-next-line no-process-env -- isolate the opt-in hook in a subprocess
          ...process.env,
          SVELTE_ESLINT_PARSER_EXPERIMENTAL_TS_SYS_HOOK: "1",
        },
      },
    );
    assert.strictEqual(child.status, 0, child.stdout + child.stderr);
    assert.ifError(child.error);
    return child;
  }

  it("resolves a `package.json` import to its translation", () => {
    runWithExtraFiles(`
        write("package.json", JSON.stringify({ name: "app", imports: { "#foo": "./Foo.svelte" } }));
        write("Foo.svelte", moduleOf("number"));
        write("app.ts", 'import { count } from "#foo"; export const x = count;');
        assert.equal(typeOfX(), "number");
    `);
  });

  it("refreshes importers after a saved edit", () => {
    runWithExtraFiles(`
        write("Foo.svelte", moduleOf("number"));
        write("app.ts", 'import { count } from "./Foo.svelte"; export const x = count;');
        assert.equal(typeOfX(), "number");
        write("Foo.svelte", moduleOf("string"));
        parse("Foo.svelte");
        assert.equal(typeOfX(), "string");
        // Nothing to refresh, so the translation is parsed only once.
        const parsed = [];
        const original = extra;
        extra = { ...original, parseForESLint(code, opts) {
          parsed.push(path.basename(opts.filePath));
          return original.parseForESLint(code, opts);
        } };
        parse("Foo.svelte");
        assert.deepEqual(parsed, ["Foo.svelte"]);
    `);
  });

  it("refreshes importers in a project service", () => {
    runWithExtraFiles(`
        const { project: _, ...rest } = options;
        options = { ...rest, projectService: true };
        write("Foo.svelte", moduleOf("number"));
        write("app.ts", 'import { count } from "./Foo.svelte"; export const x = count;');
        assert.equal(typeOfX(), "number");
        parse("Foo.svelte", moduleOf("string"));
        assert.equal(typeOfX(), "string");
    `);
  });

  it("keeps its translation for a JavaScript component", () => {
    runWithExtraFiles(`
        write("Foo.svelte", moduleOf("number"));
        write("Bar.svelte", '<script>import Foo from "./Foo.svelte";</script><Foo />');
        assert.deepEqual(filesOf(parse("Bar.svelte")), ["foo.svelte.tsx"]);
    `);
  });

  it("does not depend on `Error.prepareStackTrace`", () => {
    runWithExtraFiles(`
        for (const prepare of [(_, frames) => frames, () => ({}), () => "hidden"]) {
          Error.prepareStackTrace = prepare;
          assert.equal(ts.sys.fileExists(path.join(dir, "missing.svelte.ts")), false);
          assert.equal(Error.prepareStackTrace, prepare);
          Error.prepareStackTrace = undefined;
        }
    `);
  });

  it("warns when a real module hides the component", () => {
    const { stderr } = runWithExtraFiles(`
        write("Foo.svelte", moduleOf("number"));
        write("Foo.svelte.ts", "export const other = 1;");
        write("Bar.svelte", '<script lang="ts">import Foo from "./Foo.svelte";</script><Foo />');
        parse("Bar.svelte");
    `);
    assert.match(stderr, /both exist/u);
  });

  it("recognizes an aliased installation", () => {
    runWithExtraFiles(`
        // Copied, because the real path of a link has the package name.
        const from = path.join(modules, "typescript-eslint-parser-for-extra-files");
        const alias = path.join(dir, "alias", "node_modules", "extra");
        fs.cpSync(path.join(from, "lib"), path.join(alias, "lib"), { recursive: true });
        fs.copyFileSync(path.join(from, "package.json"), path.join(alias, "package.json"));
        for (const name of ["typescript", "@typescript-eslint", "tinyglobby"]) {
          fs.symlinkSync(path.join(path.dirname(fs.realpathSync(from)), name), path.join(dir, "alias", "node_modules", name), "dir");
        }
        extra = await import(pathToFileURL(path.join(alias, "lib", "index.js")).href);
        write("Foo.svelte", moduleOf("number"));
        write("Bar.svelte", '<script lang="ts">import Foo from "./Foo.svelte";</script><Foo />');
        assert.deepEqual(filesOf(parse("Bar.svelte")), ["foo.svelte.tsx"]);
    `);
  });

  it("keeps the svelte2tsx event types after a saved edit", () => {
    runWithExtraFiles(`
        const foo = (type) => '<script lang="ts">import { createEventDispatcher } from "svelte"; const emit = createEventDispatcher<{ foo: ' + type + ' }>(); emit("foo", null!);</script>';
        write("Foo.svelte", foo("number"));
        write("Bar.svelte", '<script lang="ts">import Foo from "./Foo.svelte";</script><Foo on:foo={(e) => e.detail} />');
        function detail() {
          const result = parse("Bar.svelte");
          const checker = result.services.program.getTypeChecker();
          const element = result.ast.body.find((node) => node.type === "SvelteElement");
          const expression = element.startTag.attributes[0].expression.body;
          return checker.typeToString(checker.getTypeAtLocation(result.services.esTreeNodeToTSNodeMap.get(expression)));
        }
        assert.equal(detail(), "number");
        write("Foo.svelte", foo("string"));
        parse("Foo.svelte");
        assert.equal(detail(), "string");
        assert.equal(detail(), "string");
        // The component itself is linted again, as an editor does.
        parse("Foo.svelte");
        assert.equal(detail(), "string");
        write("Foo.svelte", foo("boolean"));
        parse("Foo.svelte");
        parse("Foo.svelte");
        assert.equal(detail(), "boolean");
    `);
  });

  it("resolves a `package.json` import in a JavaScript component", () => {
    runWithExtraFiles(`
        write("package.json", JSON.stringify({ name: "app", imports: { "#foo": "./Foo.svelte" } }));
        write("Foo.svelte", moduleOf("number"));
        write("Bar.svelte", '<script>import { count } from "#foo"; const x = count;</script>{x}');
        const result = parse("Bar.svelte");
        const checker = result.services.program.getTypeChecker();
        const script = result.ast.body.find((node) => node.type === "SvelteScriptElement");
        const id = script.body.find((node) => node.type === "VariableDeclaration").declarations[0].id;
        assert.equal(checker.typeToString(checker.getTypeAtLocation(result.services.esTreeNodeToTSNodeMap.get(id))), "number");
    `);
  });

  it("refreshes importers after an unsaved edit and its revert", () => {
    runWithExtraFiles(`
        write("Foo.svelte", moduleOf("number"));
        write("app.ts", 'import { count } from "./Foo.svelte"; export const x = count;');
        assert.equal(typeOfX(), "number");
        parse("Foo.svelte", moduleOf("boolean"));
        assert.equal(typeOfX(), "boolean");
        parse("Foo.svelte");
        assert.equal(typeOfX(), "number");
    `);
  });

  it("refreshes importers of a linked workspace component", () => {
    runWithExtraFiles(`
        write("ui/package.json", JSON.stringify({ name: "ui", exports: { "./*.svelte": "./*.svelte" } }));
        write("ui/Foo.svelte", moduleOf("number"));
        fs.mkdirSync(path.join(dir, "links", "node_modules"), { recursive: true });
        fs.symlinkSync(path.join(dir, "ui"), path.join(dir, "links", "node_modules", "ui"), "dir");
        write("app.ts", 'import { count } from "ui/Foo.svelte"; export const x = count;');
        // \`ui\` resolves through the link in \`links/node_modules\`.
        write("tsconfig.json", JSON.stringify({ compilerOptions: { strict: true, module: "ESNext", moduleResolution: "Bundler", typeRoots: [], types: [], baseUrl: ".", paths: { "ui/*": ["./links/node_modules/ui/*"] } }, include: ["./*.ts", "./ui/*.svelte"] }));
        assert.equal(typeOfX(), "number");
        write("ui/Foo.svelte", moduleOf("string"));
        parse("ui/Foo.svelte");
        assert.equal(typeOfX(), "string");
    `);
  });

  it("refreshes a project that read the component before another one", () => {
    runWithExtraFiles(`
        write("Foo.svelte", moduleOf("number"));
        write("app.ts", 'import { count } from "./Foo.svelte"; export const x = count;');
        write("test/tsconfig.json", JSON.stringify({ compilerOptions: { strict: true, module: "ESNext", moduleResolution: "Bundler" }, include: ["./*.ts"] }));
        const test = 'import { count } from "../Foo.svelte"; export const x = count;';
        write("test/a.ts", test);
        assert.equal(typeOfX(), "number");
        write("Foo.svelte", moduleOf("string"));
        extra.parseForESLint(test, { ...options, project: path.join(dir, "test", "tsconfig.json"), filePath: path.join(dir, "test", "a.ts") });
        parse("Foo.svelte");
        assert.equal(typeOfX(), "string");
    `);
  });

  it("refreshes importers when the parser is only set for JavaScript", () => {
    runWithExtraFiles(`
        const source = (n) => "<script " + ${JSON.stringify(svelteVersion.gte(5) ? "module" : 'context="module"')} + ">export const count = " + n + ";</script>";
        write("Foo.svelte", source(1));
        write("app.ts", 'import { count } from "./Foo.svelte"; export const x = count;');
        assert.equal(typeOfX(), "1");
        write("Foo.svelte", source(2));
        parser.parseForESLint(source(2), { ...options, filePath: path.join(dir, "Foo.svelte"), parser: { js: extra } });
        assert.equal(typeOfX(), "2");
    `);
  });
});

describe("default hook regressions", () => {
  it("does not give importers the instance exports as named exports", () => {
    const diagnostics = typeCheckConsumer(
      `<script lang="ts">
  export let count: number;
  export function reset() { count = 0; }
</script>
<p>{count}</p>`,
      `import { count, reset } from "./Foo";\nexport const x: number = count;\nreset();`,
    );
    assert.deepStrictEqual(
      diagnostics.map((d) => d.code).sort((a, b) => a - b),
      [2614, 2614],
    );
  });

  it("does not hide a real `X.svelte.js` module", () => {
    withTempSvelteFile(TS_SCRIPT, (filePath) => {
      _resetTranslationCacheForTesting();
      rememberParserOptions(makeParserOptions(filePath));
      fs.writeFileSync(`${filePath}.js`, "export const value = 123;");
      try {
        const sys = {
          fileExists: (name: string) => fs.existsSync(name),
          readFile: (name: string) =>
            fs.existsSync(name) ? fs.readFileSync(name, "utf8") : undefined,
        };
        _patchTsSysForTesting(sys);
        withoutHookWarnings(() => {
          assert.strictEqual(sys.fileExists(`${filePath}.ts`), false);
        });
      } finally {
        fs.rmSync(`${filePath}.js`);
      }
    });
  });

  /** Runs `body` with the hook in a subprocess, in a folder with `Foo.svelte` and a `tsconfig.json`. */
  function runInFolder(body: string, nodeArgs: string[] = []) {
    const dir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "ts-sys-hook-default-")),
    );
    try {
      const child = spawnSync(
        process.execPath,
        [
          ...nodeArgs,
          "--import",
          "tsx/esm",
          "--input-type=module",
          "-e",
          `
        import assert from "node:assert/strict";
        import fs from "node:fs";
        import path from "node:path";
        import { createRequire } from "node:module";
        import * as tsParser from "@typescript-eslint/parser";
        import * as parser from ${JSON.stringify(new URL("../../src/index.ts", import.meta.url).href)};
        const dir = ${JSON.stringify(dir)};
        const ts = createRequire(import.meta.url)("typescript");
        const foo = path.join(dir, "Foo.svelte");
        const component = (type) => '<script lang="ts">export let count: ' + type + ";</script>";
        fs.writeFileSync(foo, component("number"));
        fs.writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { module: "ESNext", moduleResolution: "Bundler" }, include: ["*.svelte", "*.ts"] }));
        ${body}
      `,
        ],
        { encoding: "utf8", timeout: 30000, env: childEnv(undefined) },
      );
      assert.strictEqual(child.status, 0, child.stdout + child.stderr);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it("translates a TypeScript component after a parse for JavaScript only", () => {
    runInFolder(`
        parser.parseForESLint("<p>Hello</p>", { filePath: path.join(dir, "Page.svelte") });
        assert.equal(ts.sys.fileExists(foo + ".ts"), true);
    `);
  });

  it("refreshes the project service of a `.ts` importer that uses another config", () => {
    runInFolder(`
        const code = 'import Foo from "./Foo.svelte"; export { Foo };';
        fs.writeFileSync(path.join(dir, "consumer.ts"), code);
        const base = { tsconfigRootDir: dir, extraFileExtensions: [".svelte"], disallowAutomaticSingleRunInference: true };
        const read = () => tsParser.parseForESLint(code, { ...base, projectService: true, filePath: path.join(dir, "consumer.ts") })
          .services.program.getSourceFile(foo + ".ts").text.match(/count: \\w+/)[0];
        assert.equal(read(), "count: number");
        parser.parseForESLint(component("string"), { ...base, project: "./tsconfig.json", filePath: foo, parser: tsParser });
        assert.equal(read(), "count: string");
    `);
  });

  it("refreshes a `.ts` importer when typescript-eslint-parser-for-extra-files lints the component", () => {
    runInFolder(`
        const extra = await import("typescript-eslint-parser-for-extra-files");
        fs.symlinkSync(${JSON.stringify(path.resolve("node_modules"))}, path.join(dir, "node_modules"), "dir");
        const code = 'import Foo from "./Foo.svelte"; export { Foo };';
        fs.writeFileSync(path.join(dir, "consumer.ts"), code);
        const options = { tsconfigRootDir: dir, project: "./tsconfig.json", extraFileExtensions: [".svelte"], disallowAutomaticSingleRunInference: true };
        const read = () => tsParser.parseForESLint(code, { ...options, filePath: path.join(dir, "consumer.ts") })
          .services.program.getSourceFile(foo + ".ts").text.match(/count: \\w+/)[0];
        assert.equal(read(), "count: number");
        fs.writeFileSync(foo, component("string"));
        parser.parseForESLint(component("string"), { ...options, filePath: foo, parser: extra });
        assert.equal(read(), "count: string");
        parser.parseForESLint(component("boolean"), { ...options, filePath: foo, parser: extra });
        assert.equal(read(), "count: boolean");
    `);
  });

  it("does not give importers the re-exports of the instance script", () => {
    for (const reexport of [
      'export * from "svelte";',
      'export { tick } from "svelte";',
    ]) {
      const diagnostics = typeCheckConsumer(
        `<script lang="ts">${reexport}</script>`,
        `import { tick } from "./Foo";\nvoid tick;`,
      );
      assert.ok(
        diagnostics.some((d) => d.code === 2305 || d.code === 2614),
        reexport,
      );
    }
  });

  it("types no JavaScript component before the first parse", () => {
    runInFolder(`
        const plain = path.join(dir, "Plain.svelte");
        fs.writeFileSync(plain, "<script>export let count = 1;</script>");
        assert.equal(ts.sys.fileExists(plain + ".ts"), false);
        parser.parseForESLint("<p>Hello</p>", { filePath: path.join(dir, "Page.svelte"), parser: { ts: tsParser } });
        assert.equal(ts.sys.fileExists(plain + ".ts"), false);
    `);
  });

  it("finds a TypeScript script after a quoted `>` in another attribute", () => {
    runInFolder(`
        fs.writeFileSync(foo, '<script generics="T extends Record<string, unknown>" lang="ts">export let items: T[];</script>');
        parser.parseForESLint("<p>Hello</p>", { filePath: path.join(dir, "Page.svelte") });
        assert.equal(ts.sys.fileExists(foo + ".ts"), true);
    `);
  });

  for (const mode of ["projectService", "none"]) {
    it(`refreshes a project importer of a component linted with ${mode}`, () => {
      runInFolder(`
        const code = 'import Foo from "./Foo.svelte"; export { Foo };';
        fs.writeFileSync(path.join(dir, "consumer.ts"), code);
        const base = { tsconfigRootDir: dir, extraFileExtensions: [".svelte"], disallowAutomaticSingleRunInference: true };
        const read = () => tsParser.parseForESLint(code, { ...base, project: "./tsconfig.json", filePath: path.join(dir, "consumer.ts") })
          .services.program.getSourceFile(foo + ".ts").text.match(/count: \\w+/)[0];
        assert.equal(read(), "count: number");
        fs.writeFileSync(foo, component("string"));
        parser.parseForESLint(component("string"), { ...base, filePath: foo, parser: tsParser, ...(${JSON.stringify(mode)} === "none" ? {} : { projectService: true }) });
        assert.equal(read(), "count: string");
      `);
    });
  }

  for (const mode of ["project", "projectService"]) {
    it(`gives importers a component fixed after it was imported (${mode})`, () => {
      runInFolder(`
        const code = 'import Foo from "./Foo.svelte"; export { Foo };';
        fs.writeFileSync(path.join(dir, "consumer.ts"), code);
        const options = { tsconfigRootDir: dir, extraFileExtensions: [".svelte"], disallowAutomaticSingleRunInference: true, ...(${JSON.stringify(mode)} === "project" ? { project: "./tsconfig.json" } : { projectService: true }) };
        fs.writeFileSync(foo, '<script lang="ts">export let count: ;</script>');
        const read = () => Boolean(tsParser.parseForESLint(code, { ...options, filePath: path.join(dir, "consumer.ts") }).services.program.getSourceFile(foo + ".ts"));
        assert.equal(read(), false);
        fs.writeFileSync(foo, component("number"));
        parser.parseForESLint(component("number"), { ...options, filePath: foo, parser: tsParser });
        assert.equal(read(), true);
      `);
    });
  }

  it("lets typescript-eslint release its project services", () => {
    runInFolder(
      `
        fs.writeFileSync(path.join(dir, "a.ts"), "export const a = 1;");
        const services = [];
        for (let i = 0; i < 3; i++) {
          const result = tsParser.parseForESLint("export const a = 1;", { projectService: true, tsconfigRootDir: dir, filePath: path.join(dir, "a.ts") });
          services.push(new WeakRef(result.services.program));
          tsParser.clearCaches();
        }
        for (let i = 0; i < 5; i++) {
          globalThis.gc();
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.ok(services.filter((s) => s.deref()).length <= 1);
    `,
      ["--expose-gc"],
    );
  });
});

describe("TypeScript copies", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "ts-sys-hook-copies-")),
    );
    write("Foo.svelte", '<script lang="ts">export let count: number;</script>');
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function write(name: string, text: string) {
    const filePath = path.join(dir, name);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, text);
  }

  function writePackage(pkgDir: string, name: string, version = "8.0.0") {
    write(`${pkgDir}/package.json`, JSON.stringify({ name, version }));
  }

  /** Write a fake `typescript` package whose `sys` reads the real disk. */
  function writeFakeTypeScript(pkgDir: string, version: string) {
    const code = `const fs = require("fs");
module.exports = { version: ${JSON.stringify(version)}, sys: {
  readFile: (p) => fs.existsSync(p) ? fs.readFileSync(p, "utf8") : undefined,
  fileExists: (p) => fs.existsSync(p),
} };`;
    write(
      `${pkgDir}/package.json`,
      JSON.stringify({
        name: "typescript",
        version,
        main: "lib/typescript.js",
      }),
    );
    write(`${pkgDir}/lib/typescript.js`, code);
    // Before TypeScript 5.3, this entry point has its own `sys`.
    write(`${pkgDir}/lib/tsserverlibrary.js`, code);
  }

  /** Whether `module`, required from `from`, sees the companion after the hook is installed in `cwd`. */
  function seesCompanion(
    module: string,
    from: string,
    { cwd = ".", before = "" } = {},
  ): string {
    const child = spawnSync(
      process.execPath,
      [
        "--import",
        pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm")).href,
        "--input-type=module",
        "-e",
        `
        import { createRequire } from "node:module";
        ${before}
        await import(${JSON.stringify(new URL("../../src/index.ts", import.meta.url).href)});
        const ts = createRequire(${JSON.stringify(path.join(dir, from, "x.js"))})(${JSON.stringify(module)});
        console.log(ts.version, ts.sys.fileExists(${JSON.stringify(path.join(dir, "Foo.svelte.ts"))}));
      `,
      ],
      {
        cwd: path.join(dir, cwd),
        encoding: "utf8",
        timeout: 30000,
        env: {
          // eslint-disable-next-line no-process-env -- isolate the opt-in hook in a subprocess
          ...process.env,
          SVELTE_ESLINT_PARSER_EXPERIMENTAL_TS_SYS_HOOK: "1",
        },
      },
    );
    assert.strictEqual(child.status, 0, child.stdout + child.stderr);
    return child.stdout.trim();
  }

  // The cwd reaches a newer copy than the one typescript-eslint loads. A copy
  // patched only at the first `.svelte` parse misses the `.ts` files parsed
  // before it, and a project service copies `ts.sys` when it is created.
  it("patches the copy typescript-eslint uses at import, not only the newest one", () => {
    const parser = "node_modules/@typescript-eslint/parser";
    const estree = `${parser}/node_modules/@typescript-eslint/typescript-estree`;
    writeFakeTypeScript("node_modules/typescript", "99.0.0");
    writePackage(parser, "@typescript-eslint/parser");
    writePackage(estree, "@typescript-eslint/typescript-estree");
    writeFakeTypeScript(`${estree}/node_modules/typescript`, "1.0.0");
    assert.strictEqual(seesCompanion("typescript", estree), "1.0.0 true");
  });

  it("patches the tsserver entry point the project service uses", () => {
    const estree = "node_modules/@typescript-eslint/typescript-estree";
    const service = `${estree}/node_modules/@typescript-eslint/project-service`;
    writePackage(estree, "@typescript-eslint/typescript-estree");
    writePackage(service, "@typescript-eslint/project-service");
    writeFakeTypeScript(`${service}/node_modules/typescript`, "5.2.0");
    assert.strictEqual(
      seesCompanion("typescript/lib/tsserverlibrary", service),
      "5.2.0 true",
    );
  });

  it("patches a linked copy whose folder has another name", () => {
    writeFakeTypeScript("typescript-1.0.0", "1.0.0");
    fs.mkdirSync(path.join(dir, "node_modules"));
    fs.symlinkSync(
      path.join(dir, "typescript-1.0.0"),
      path.join(dir, "node_modules/typescript"),
      "junction",
    );
    assert.strictEqual(seesCompanion("typescript", "."), "1.0.0 true");
  });

  it("translates with another parser copy when the newest one fails", () => {
    const realParser = createRequire(import.meta.url).resolve(
      "@typescript-eslint/parser",
    );
    // The newest copy loads, but cannot parse this component, e.g. with an
    // older TypeScript. The copy of \`typescript-eslint\` can.
    write(
      "Foo.svelte",
      '<script lang="ts">import data from "./data.json" with { type: "json" }; export let count: number;</script>',
    );
    write(
      "node_modules/@typescript-eslint/parser/package.json",
      JSON.stringify({ name: "@typescript-eslint/parser", version: "99.0.0" }),
    );
    write(
      "node_modules/@typescript-eslint/parser/index.js",
      `const real = require(${JSON.stringify(realParser)});
module.exports = { ...real, parseForESLint(code, options) {
  if (code.includes("with {")) throw new Error("unsupported");
  return real.parseForESLint(code, options);
} };`,
    );
    const nested =
      "node_modules/typescript-eslint/node_modules/@typescript-eslint/parser";
    writePackage("node_modules/typescript-eslint", "typescript-eslint");
    writePackage(nested, "@typescript-eslint/parser");
    write(
      `${nested}/index.js`,
      `module.exports = require(${JSON.stringify(realParser)});`,
    );
    assert.match(
      seesCompanion("typescript", path.relative(dir, path.dirname(realParser))),
      / true$/u,
    );
  });

  it("refreshes the watch programs of another parser copy", () => {
    const require = createRequire(import.meta.url);
    const lib = require.resolve("@typescript-eslint/parser");
    // Another copy of `@typescript-eslint/parser` and typescript-estree.
    const pnpm = path.join(
      path.dirname(fs.realpathSync(path.resolve("node_modules/typescript"))),
      "../..",
    );
    const webFolder = fs
      .readdirSync(pnpm)
      .filter((name) => name.startsWith("@typescript-eslint+parser@"))
      .map((name) =>
        path.join(
          pnpm,
          name,
          "node_modules/@typescript-eslint/parser/dist/index.js",
        ),
      )
      .find(
        (entry) =>
          fs.existsSync(entry) &&
          fs.realpathSync(entry) !== fs.realpathSync(lib),
      );
    // Only pnpm installs several copies here.
    if (!webFolder) return;
    const child = spawnSync(
      process.execPath,
      [
        "--import",
        pathToFileURL(require.resolve("tsx/esm")).href,
        "--input-type=module",
        "-e",
        `
        import fs from "node:fs";
        import path from "node:path";
        import { createRequire } from "node:module";
        import assert from "node:assert/strict";
        const svelte = await import(${JSON.stringify(new URL("../../src/index.ts", import.meta.url).href)});
        const require = createRequire(import.meta.url);
        const lib = require(${JSON.stringify(lib)});
        const web = require(${JSON.stringify(webFolder)});
        const dir = ${JSON.stringify(dir)};
        const opts = { tsconfigRootDir: dir, extraFileExtensions: [".svelte"], disallowAutomaticSingleRunInference: true };
        const source = (type) => '<script ' + ${JSON.stringify(svelteVersion.gte(5) ? "module" : 'context="module"')} + ' lang="ts">export type T = ' + type + ';</script>';
        const foo = path.join(dir, "lib", "Foo.svelte");
        const code = 'import type { T } from "../lib/Foo.svelte"; let x: T;';
        for (const name of ["lib", "web"]) {
          fs.mkdirSync(path.join(dir, name), { recursive: true });
          fs.writeFileSync(path.join(dir, name, "tsconfig.json"), JSON.stringify({ compilerOptions: { module: "ESNext", moduleResolution: "Bundler", types: [] }, include: ["./*"] }));
        }
        fs.writeFileSync(foo, source("string"));
        fs.writeFileSync(path.join(dir, "web", "app.ts"), code);
        function type() {
          const { ast, services } = web.parseForESLint(code, { ...opts, project: "./web/tsconfig.json", filePath: path.join(dir, "web", "app.ts") });
          const checker = services.program.getTypeChecker();
          const id = services.esTreeNodeToTSNodeMap.get(ast.body[1].declarations[0].id);
          return checker.typeToString(checker.getTypeAtLocation(id));
        }
        svelte.parseForESLint(source("string"), { ...opts, project: "./lib/tsconfig.json", parser: lib, filePath: foo });
        assert.equal(type(), "string");
        fs.writeFileSync(foo, source("number"));
        svelte.parseForESLint(source("number"), { ...opts, project: "./lib/tsconfig.json", parser: lib, filePath: foo });
        assert.equal(type(), "number");
      `,
      ],
      {
        encoding: "utf8",
        timeout: 30000,
        env: {
          // eslint-disable-next-line no-process-env -- isolate the opt-in hook in a subprocess
          ...process.env,
          SVELTE_ESLINT_PARSER_EXPERIMENTAL_TS_SYS_HOOK: "1",
        },
      },
    );
    assert.strictEqual(child.status, 0, child.stdout + child.stderr);
  });

  it("patches the copy that only the running linter reaches", () => {
    writeFakeTypeScript("app/node_modules/typescript", "2.0.0");
    writePackage("tools/node_modules/eslint", "eslint", "9.0.0");
    write("tools/node_modules/eslint/lib/linter/linter.js", "");
    writeFakeTypeScript("tools/node_modules/typescript", "1.0.0");
    assert.strictEqual(
      seesCompanion("typescript", "tools", {
        cwd: "app",
        before: `createRequire(import.meta.url)(${JSON.stringify(path.join(dir, "tools/node_modules/eslint/lib/linter/linter.js"))});`,
      }),
      "1.0.0 true",
    );
  });
});

describe("loadModuleCopies", () => {
  it("finds a package that only one of its users reaches", () => {
    const dir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "load-module-copies-")),
    );
    try {
      const user = path.join(dir, "node_modules/some-user");
      const dependency = path.join(user, "node_modules/some-parser");
      fs.mkdirSync(dependency, { recursive: true });
      fs.writeFileSync(path.join(user, "package.json"), "{}");
      fs.writeFileSync(path.join(dependency, "package.json"), "{}");
      fs.writeFileSync(
        path.join(dependency, "index.js"),
        "module.exports = 'found';",
      );
      const child = spawnSync(
        process.execPath,
        [
          "--import",
          pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm")).href,
          "--input-type=module",
          "-e",
          `
          const { loadModuleCopies } = await import(${JSON.stringify(new URL("../../src/utils/cjs-module.ts", import.meta.url).href)});
          console.log(JSON.stringify([
            loadModuleCopies("some-parser", []),
            loadModuleCopies("some-parser", ["some-user"]),
            loadModuleCopies("some-parser", ["some-user"], "some-user"),
          ]));
        `,
        ],
        {
          cwd: dir,
          encoding: "utf8",
          timeout: 30000,
          env: childEnv(undefined),
        },
      );
      assert.strictEqual(child.stdout.trim(), '[[],["found"],["found"]]');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("finds a package through a user that is already loaded", () => {
    const dir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "load-module-copies-")),
    );
    try {
      // Only a workspace package reaches the user, as a config there loads it.
      const user = path.join(dir, "packages/web/node_modules/some-user");
      const dependency = path.join(user, "node_modules/some-parser");
      fs.mkdirSync(dependency, { recursive: true });
      fs.writeFileSync(path.join(user, "package.json"), "{}");
      fs.writeFileSync(path.join(user, "index.js"), "");
      fs.writeFileSync(path.join(dependency, "package.json"), "{}");
      fs.writeFileSync(
        path.join(dependency, "index.js"),
        "module.exports = 'found';",
      );
      const child = spawnSync(
        process.execPath,
        [
          "--import",
          pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm")).href,
          "--input-type=module",
          "-e",
          `
          import { createRequire } from "node:module";
          const { loadModuleCopies } = await import(${JSON.stringify(new URL("../../src/utils/cjs-module.ts", import.meta.url).href)});
          const before = loadModuleCopies("some-parser", ["some-user"]);
          createRequire(import.meta.url)(${JSON.stringify(path.join(user, "index.js"))});
          console.log(JSON.stringify([before, loadModuleCopies("some-parser", ["some-user"])]));
        `,
        ],
        { cwd: dir, encoding: "utf8", timeout: 30000 },
      );
      assert.strictEqual(child.stdout.trim(), '[[],["found"]]', child.stderr);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// e.g. one nested under a plugin. They share one `ts.sys`.
describe("several copies of this package", () => {
  let dir: string, copyRoot: string;
  beforeEach(() => {
    dir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "ts-sys-hook-copies-")),
    );
    copyRoot = path.join(dir, "plugin");

    fs.cpSync(path.resolve("src"), path.join(copyRoot, "src"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(copyRoot, "package.json"),
      JSON.stringify({ type: "module" }),
    );
    // So the copy resolves the same dependencies.
    fs.symlinkSync(
      path.resolve("node_modules"),
      path.join(copyRoot, "node_modules"),
      "dir",
    );
    fs.writeFileSync(
      path.join(dir, "Foo.svelte"),
      '<script lang="ts">export let count: number;</script>',
    );
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Replace the code of a file in the plugin's copy. */
  function editCopy(file: string, from: string, to: string) {
    const filePath = path.join(copyRoot, "src", file);
    const code = fs.readFileSync(filePath, "utf8");
    assert.ok(code.includes(from));
    fs.writeFileSync(filePath, code.replace(from, to));
  }

  /** Run `body` with the plugin's copy (`plugin`) loaded before this one (`app`). */
  function runCopies(body: string) {
    const child = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx/esm",
        "--input-type=module",
        "-e",
        `
        import assert from "node:assert/strict";
        import fs from "node:fs";
        import path from "node:path";
        import { createRequire } from "node:module";
        import * as tsParser from "@typescript-eslint/parser";
        const plugin = await import(${JSON.stringify(pathToFileURL(path.join(copyRoot, "src/index.ts")).href)});
        const app = await import(${JSON.stringify(new URL("../../src/index.ts", import.meta.url).href)});
        const dir = ${JSON.stringify(dir)};
        const ts = createRequire(import.meta.url)("typescript");
        const foo = path.join(dir, "Foo.svelte");
        const component = (type) => '<script lang="ts">export let count: ' + type + ";</script>";
        const options = { filePath: foo, parser: tsParser, extraFileExtensions: [".svelte"] };
        ${body}
      `,
      ],
      {
        encoding: "utf8",
        timeout: 30000,
        env: {
          // eslint-disable-next-line no-process-env -- isolate the opt-in hook in a subprocess
          ...process.env,
          SVELTE_ESLINT_PARSER_EXPERIMENTAL_TS_SYS_HOOK: "1",
        },
      },
    );
    assert.strictEqual(child.status, 0, child.stdout + child.stderr);
  }

  it("serves what any copy parsed", () => {
    runCopies(`
        for (const [copy, type] of [[plugin, "string"], [app, "boolean"], [plugin, "bigint"]]) {
          copy.parseForESLint(component(type), options);
          assert.match(ts.sys.readFile(foo + ".ts"), new RegExp("count: " + type));
        }
    `);
  });

  it("refreshes the programs that another copy did not refresh", () => {
    runCopies(`
        const code = 'import Foo from "./Foo.svelte"; export { Foo };';
        fs.writeFileSync(path.join(dir, "consumer.ts"), code);
        fs.writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { module: "ESNext", moduleResolution: "Bundler" }, include: ["*.svelte", "*.ts"] }));
        const base = { ...options, tsconfigRootDir: dir, disallowAutomaticSingleRunInference: true };
        const project = { ...base, project: "./tsconfig.json" };
        const read = () => tsParser.parseForESLint(code, { ...project, filePath: path.join(dir, "consumer.ts") })
          .services.program.getSourceFile(foo + ".ts").text.match(/count: \\w+/)[0];
        app.parseForESLint(component("number"), project);
        assert.equal(read(), "count: number");
        plugin.parseForESLint(component("string"), { ...base, projectService: true });
        app.parseForESLint(component("string"), project);
        assert.equal(read(), "count: string");
    `);
  });

  it("patches a TypeScript that is loaded between the first parses of two copies", () => {
    const lib = path.join(dir, "config/node_modules/typescript/lib");
    fs.mkdirSync(lib, { recursive: true });
    fs.writeFileSync(
      path.join(lib, "typescript.js"),
      `const fs = require("fs");
module.exports = { sys: {
  readFile: (p) => fs.existsSync(p) ? fs.readFileSync(p, "utf8") : undefined,
  fileExists: (p) => fs.existsSync(p),
} };`,
    );
    runCopies(`
        plugin.parseForESLint(component("number"), options);
        const other = createRequire(import.meta.url)(${JSON.stringify(path.join(lib, "typescript.js"))});
        assert.equal(other.sys.fileExists(foo + ".ts"), false);
        app.parseForESLint(component("number"), options);
        assert.equal(other.sys.fileExists(foo + ".ts"), true);
    `);
  });

  it("translates with the copy that parses, not the first one", () => {
    // As an older Svelte compiler that cannot parse the component.
    editCopy(
      "parser/svelte-to-virtual-ts.ts",
      "): string | null {",
      "): string | null {\n  if (filePath) return null;",
    );
    runCopies(`
        app.parseForESLint("<p></p>", { ...options, filePath: path.join(dir, "Page.svelte") });
        assert.equal(ts.sys.fileExists(foo + ".ts"), true);
    `);
  });

  it("does not keep a failure from a copy with options for JavaScript only", () => {
    runCopies(`
        plugin.parseForESLint("<p>Hello</p>", { filePath: path.join(dir, "Page.svelte") });
        assert.equal(ts.sys.fileExists(foo + ".ts"), true);
        app.parseForESLint(component("number"), { ...options, filePath: path.join(dir, "Parent.svelte") });
        assert.equal(ts.sys.fileExists(foo + ".ts"), true);
    `);
  });

  it("does not reuse a translation from a copy with other runes options", () => {
    runCopies(`
        fs.writeFileSync(foo, '<script lang="ts">let { count }: { count: number } = $props();</script>');
        const parent = '<script lang="ts">import Foo from "../Foo.svelte";</script><Foo count={1}/>';
        const opts = { ...options, tsconfigRootDir: dir, disallowAutomaticSingleRunInference: true };
        app.parseForESLint("<p>hi</p>", { ...opts, filePath: path.join(dir, "Other.svelte") });
        const texts = {};
        for (const [copy, name] of [[plugin, "legacy"], [app, "app"]]) {
          const folder = path.join(dir, name);
          fs.mkdirSync(folder);
          const filePath = path.join(folder, "Parent.svelte");
          fs.writeFileSync(filePath, parent);
          fs.writeFileSync(path.join(folder, "tsconfig.json"), JSON.stringify({ compilerOptions: { module: "ESNext", moduleResolution: "Bundler" }, include: ["*.svelte"] }));
          const { services } = copy.parseForESLint(parent, { ...opts, filePath, project: "./" + name + "/tsconfig.json", svelteFeatures: { runes: name === "app" } });
          texts[name] = services.program.getSourceFile(foo + ".ts").text;
        }
        assert.notEqual(texts.app, texts.legacy);
        assert.equal(texts.app, app.parseForESLint(fs.readFileSync(foo, "utf8"), { ...opts, svelteFeatures: { runes: true } }) && ts.sys.readFile(foo + ".ts"));
    `);
  });

  it("refreshes for each installation of a parser named by a string", () => {
    // The plugin's copy resolves another `@typescript-eslint/parser`.
    const root = path.resolve("node_modules");
    const pnpm = path.join(
      path.dirname(fs.realpathSync(path.join(root, "typescript"))),
      "../..",
    );
    const own = fs.realpathSync(path.join(root, "@typescript-eslint/parser"));
    const other = fs
      .readdirSync(pnpm)
      .filter((name) => name.startsWith("@typescript-eslint+parser@"))
      .map((name) =>
        path.join(pnpm, name, "node_modules/@typescript-eslint/parser"),
      )
      .find(
        (folder) =>
          fs.existsSync(path.join(folder, "dist/index.js")) &&
          fs.realpathSync(folder) !== own,
      );
    // Only pnpm installs several copies here.
    if (!other) return;
    const modules = path.join(copyRoot, "node_modules");
    fs.unlinkSync(modules);
    fs.mkdirSync(path.join(modules, "@typescript-eslint"), { recursive: true });
    for (const name of fs.readdirSync(root)) {
      if (name === "@typescript-eslint" || name === ".bin") continue;
      fs.symlinkSync(path.join(root, name), path.join(modules, name), "dir");
    }
    for (const name of fs.readdirSync(path.join(root, "@typescript-eslint"))) {
      fs.symlinkSync(
        name === "parser" ? other : path.join(root, "@typescript-eslint", name),
        path.join(modules, "@typescript-eslint", name),
        "dir",
      );
    }
    runCopies(`
        const code = 'import Foo from "./Foo.svelte"; export { Foo };';
        fs.writeFileSync(path.join(dir, "consumer.ts"), code);
        fs.writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { module: "ESNext", moduleResolution: "Bundler" }, include: ["*.svelte", "*.ts"] }));
        const opts = { ...options, parser: "@typescript-eslint/parser", project: "./tsconfig.json", tsconfigRootDir: dir, disallowAutomaticSingleRunInference: true };
        const read = () => tsParser.parseForESLint(code, { ...opts, filePath: path.join(dir, "consumer.ts") })
          .services.program.getSourceFile(foo + ".ts").text.match(/count: \\w+/)[0];
        app.parseForESLint(component("number"), opts);
        assert.equal(read(), "count: number");
        plugin.parseForESLint(component("string"), opts);
        app.parseForESLint(component("string"), opts);
        assert.equal(read(), "count: string");
    `);
  });

  it("does not count a parse with `project: false` as a refresh", () => {
    runCopies(`
        const code = 'import Foo from "./Foo.svelte"; export { Foo };';
        fs.writeFileSync(path.join(dir, "consumer.ts"), code);
        fs.writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { module: "ESNext", moduleResolution: "Bundler" }, include: ["*.svelte", "*.ts"] }));
        const project = { ...options, project: "./tsconfig.json", tsconfigRootDir: dir, disallowAutomaticSingleRunInference: true };
        const read = () => tsParser.parseForESLint(code, { ...project, filePath: path.join(dir, "consumer.ts") })
          .services.program.getSourceFile(foo + ".ts").text.match(/count: \\w+/)[0];
        app.parseForESLint(component("number"), project);
        assert.equal(read(), "count: number");
        plugin.parseForESLint(component("string"), { ...project, project: false });
        app.parseForESLint(component("string"), project);
        assert.equal(read(), "count: string");
    `);
  });

  it("translates with the copy of the Svelte that the component resolves", () => {
    // As a copy in a workspace with Svelte 4, which translates any component.
    editCopy("ts-sys-hook.ts", "svelte: compilerVersion,", 'svelte: "4.2.20",');
    editCopy(
      "parser/svelte-to-virtual-ts.ts",
      "): string | null {",
      '): string | null {\n  if (filePath) return "export const fromPlugin = 1;";',
    );
    runCopies(`
        // The component resolves the Svelte of this copy.
        fs.symlinkSync(${JSON.stringify(path.resolve("node_modules"))}, path.join(dir, "node_modules"), "dir");
        fs.mkdirSync(path.join(dir, "legacy"));
        plugin.parseForESLint('<script lang="ts">export let name: string;</script>', { ...options, filePath: path.join(dir, "legacy", "Other.svelte") });
        assert.doesNotMatch(ts.sys.readFile(foo + ".ts"), /fromPlugin/);
    `);
  });

  it("refreshes the translation of the extra-files parser in each project", () => {
    runCopies(`
        const extra = await import("typescript-eslint-parser-for-extra-files");
        fs.symlinkSync(${JSON.stringify(path.resolve("node_modules"))}, path.join(dir, "node_modules"), "dir");
        const source = (type) => '<script ' + ${JSON.stringify(svelteVersion.gte(5) ? "module" : 'context="module"')} + ' lang="ts">export const count: ' + type + ' = null!;</script>';
        const code = 'import { count } from "./Foo.svelte"; export const x = count;';
        fs.writeFileSync(foo, source("number"));
        fs.writeFileSync(path.join(dir, "app.ts"), code);
        for (const name of ["app", "plugin"]) {
          fs.writeFileSync(path.join(dir, "tsconfig." + name + ".json"), JSON.stringify({
            compilerOptions: { module: "ESNext", moduleResolution: "Bundler", types: [], strict: true },
            include: name === "app" ? ["Foo.svelte", "app.ts"] : ["Foo.svelte"],
          }));
        }
        const opts = { project: "./tsconfig.app.json", tsconfigRootDir: dir, extraFileExtensions: [".svelte"], disallowAutomaticSingleRunInference: true };
        function read() {
          const { services, ast } = extra.parseForESLint(code, { ...opts, filePath: path.join(dir, "app.ts") });
          const checker = services.program.getTypeChecker();
          const id = ast.body[1].declaration.declarations[0].id;
          return checker.typeToString(checker.getTypeAtLocation(services.esTreeNodeToTSNodeMap.get(id)));
        }
        assert.equal(read(), "number");
        fs.writeFileSync(foo, source("string"));
        plugin.parseForESLint(source("string"), { ...opts, parser: extra, filePath: foo, project: "./tsconfig.plugin.json" });
        app.parseForESLint(source("string"), { ...opts, parser: extra, filePath: foo });
        assert.equal(read(), "string");
    `);
  });

  it("uses the TypeScript parser that only a later copy reaches", () => {
    editCopy(
      "ts-sys-hook.ts",
      "if (fallbackParserOptions !== undefined) return fallbackParserOptions;",
      "if (fallbackParserOptions === undefined) return [];",
    );
    runCopies(`
        assert.equal(ts.sys.fileExists(foo + ".ts"), true);
    `);
  });
});

describe("virtual companion lifecycle", () => {
  it("recovers after edits, parse failures, real-module collisions and deletion", () => {
    withTempSvelteFile(
      '<script lang="ts">export let value: string;</script>',
      (filePath) => {
        _resetTranslationCacheForTesting();
        rememberParserOptions(makeParserOptions(filePath));
        const companion = `${filePath}.ts`;
        const sys = {
          fileExists: (name: string) => fs.existsSync(name),
          readFile: (name: string) =>
            fs.existsSync(name) ? fs.readFileSync(name, "utf8") : undefined,
        };
        _patchTsSysForTesting(sys);
        let timestamp = fs.statSync(filePath).mtimeMs;

        function replace(source: string): void {
          fs.writeFileSync(filePath, source);
          timestamp += 2000;
          fs.utimesSync(filePath, timestamp / 1000, timestamp / 1000);
        }

        assert.strictEqual(sys.fileExists(companion), true);
        assert.match(sys.readFile(companion)!, /value: string/u);
        replace('<script lang="ts">export let value: number;</script>');
        assert.match(sys.readFile(companion)!, /value: number/u);
        replace('<script lang="ts">export let = </script>');
        assert.strictEqual(sys.fileExists(companion), false);
        assert.strictEqual(sys.readFile(companion), undefined);
        replace('<script lang="ts">export let value: boolean;</script>');
        assert.strictEqual(sys.fileExists(companion), true);
        assert.match(sys.readFile(companion)!, /value: boolean/u);
        fs.writeFileSync(companion, "export default 42;");
        withoutHookWarnings(() => {
          assert.strictEqual(sys.fileExists(companion), true);
          assert.strictEqual(sys.readFile(companion), "export default 42;");
        });
        fs.unlinkSync(companion);
        assert.match(sys.readFile(companion)!, /value: boolean/u);
        fs.unlinkSync(filePath);
        assert.strictEqual(sys.fileExists(companion), false);
        assert.strictEqual(sys.readFile(companion), undefined);
      },
    );
  });
});

describe("imported component props in templates", () => {
  const component = `<script lang="ts">export let value: (input: number) => string;</script>`;
  for (const { name, template, errors } of [
    {
      name: "contextually types callback parameters",
      template: `<Foo value={input => input.toFixed(2)} />
        <Components.Foo value={input => input.toFixed(2)} />`,
      errors: [],
    },
    {
      name: "rejects wrong callback parameter operations",
      template: "<Foo value={input => input.toUpperCase()} />",
      errors: [2339],
    },
    {
      name: "rejects wrong callback return types",
      template: "<Foo value={input => 123} />",
      errors: [2352],
    },
  ]) {
    it(name, () => {
      const diagnostics = realResolutionDiagnostics(
        component,
        "const Components = { Foo }; type InstanceType<T> = never;",
        { template },
      );
      assert.deepStrictEqual(
        diagnostics.map((d) => d.code),
        errors,
        diagnostics
          .map((d) => ts.flattenDiagnosticMessageText(d.messageText, " "))
          .join("\n"),
      );
    });
  }
});

describe("component instance exports", () => {
  function codesOf(diagnostics: ts.Diagnostic[]): string {
    return diagnostics
      .map(
        (d) =>
          `TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`,
      )
      .join("; ");
  }

  describeSvelte5("runes", () => {
    const COMPONENT = `<script lang="ts">
  let { value }: { value: string } = $props();
  export const open = (id: number): string => String(id);
  export function close(): void {}
  class Handle {}
  export { Handle as Ref };
</script>
<p>{value}</p>`;

    it("types the instance with the exported members", () => {
      const diagnostics = typeCheckConsumer(
        COMPONENT,
        `declare const instance: Foo;
const opened: string = instance.open(1);
instance.close();
const ref: typeof instance.Ref = class {};
void opened; void ref;`,
      );
      assert.deepStrictEqual(diagnostics, [], codesOf(diagnostics));
    });

    it("rejects misuse of an exported member", () => {
      const diagnostics = typeCheckConsumer(
        COMPONENT,
        `declare const instance: Foo;
const opened: number = instance.open("x");
const closed: number = instance.close();
void opened; void closed;`,
      );
      assert.deepStrictEqual(
        diagnostics.map((d) => d.code).sort((a, b) => a - b),
        [2322, 2322, 2345],
        codesOf(diagnostics),
      );
    });

    it("returns the exports from `ReturnType<typeof Foo>`", () => {
      const diagnostics = typeCheckConsumer(
        COMPONENT,
        `declare const instance: ReturnType<typeof Foo>;
const opened: string = instance.open(1);
instance.missing();
void opened;`,
      );
      // Unlike the legacy class type, the call result has no index signature.
      assert.deepStrictEqual(
        diagnostics.map((d) => d.code),
        [2339],
        codesOf(diagnostics),
      );
    });

    it("keeps `ComponentProps` and `ComponentEvents` resolving", () => {
      const diagnostics = typeCheckConsumer(
        COMPONENT,
        `const a: import("svelte").ComponentProps<typeof Foo>["value"] = 1;
type E = import("svelte").ComponentEvents<Foo>;
const e: E = {};
void a; void e;`,
      );
      assert.deepStrictEqual(
        diagnostics.map((d) => d.code),
        [2322],
        codesOf(diagnostics),
      );
    });

    it("leaves the component type unchanged without exports", () => {
      const code = translate(`<script lang="ts">
  let { value }: { value: string } = $props();
</script>
<p>{value}</p>`);
      assertComponentExport(code, `{ value: string }`);
    });

    it("ignores module-script and type-only exports", () => {
      const code = translate(`<script lang="ts" module>
  export const shared = 1;
</script>
<script lang="ts">
  let { value }: { value: string } = $props();
  export type Kind = "a";
</script>
<p>{value}</p>`);
      assertComponentExport(code, `{ value: string }`);
    });
  });

  const LEGACY_COMPONENT = `<script lang="ts">
  export let value: string;
  let count = 0;
  export { count };
  export function reset(): void {}
</script>
<p>{value}{count}</p>`;

  it("types legacy instance exports", () => {
    const diagnostics = typeCheckConsumer(
      LEGACY_COMPONENT,
      `declare const instance: Foo;
const result: number = instance.reset();
void result;`,
    );
    assert.deepStrictEqual(
      diagnostics.map((d) => d.code),
      [2322],
      codesOf(diagnostics),
    );
  });

  it("does not treat a legacy `export let` prop as an export", () => {
    const code = translate(LEGACY_COMPONENT);
    assert.ok(
      code.includes(" & { reset: typeof reset }"),
      `expected only \`reset\` in the exports type:\n${code}`,
    );
  });
});

describeSvelte5("snippet parameters passed to a component", () => {
  const component = `<script lang="ts">
  import type { Snippet } from "svelte";
  let { content, footer }: {
    content: Snippet<[{ close: () => void; count: number }]>;
    footer?: Snippet<[string, number]>;
  } = $props();
</script>`;
  for (const { name, template, errors } of [
    {
      name: "types parameters from the snippet prop",
      template: `<Foo>
  {#snippet content({ close, count })}
    {close()}{count.toFixed(0)}
  {/snippet}
  {#snippet footer(label, size)}{label.toUpperCase()}{size.toFixed(0)}{/snippet}
</Foo>`,
      errors: [],
    },
    {
      name: "rejects misuse of a typed parameter",
      template: `<Foo>
  {#snippet content({ close })}{close(1)}{/snippet}
  {#snippet footer(label)}{label.toFixed(0)}{/snippet}
</Foo>`,
      // TS2551 is "property does not exist, did you mean …?".
      errors: [2551, 2554],
    },
    {
      name: "keeps an explicit annotation",
      template: `<Foo>
  {#snippet content(props: { close: () => void; count: number })}{props.count}{/snippet}
</Foo>`,
      errors: [],
    },
    {
      name: "leaves a snippet the component does not declare as `any`",
      template: `<Foo content={undefined!}>
  {#snippet extra(value)}{value.anything()}{/snippet}
</Foo>`,
      errors: [],
    },
  ]) {
    it(name, () => {
      const diagnostics = realResolutionDiagnostics(component, "", {
        template,
      });
      assert.deepStrictEqual(
        diagnostics.map((d) => d.code).sort((a, b) => a - b),
        errors,
        diagnostics
          .map((d) => ts.flattenDiagnosticMessageText(d.messageText, " "))
          .join("\n"),
      );
    });
  }

  it("keeps the parameter locations and tokens of the source", () => {
    const source = `<script lang="ts">
  import Foo from "./Foo.svelte";
</script>
<Foo>
  {#snippet content({ close }, /* c */ second)}{close}{second}{/snippet}
</Foo>`;
    const result = parseComponent(source);
    const snippet = (result.ast.body as any[])
      .find((n) => n.type === "SvelteElement")
      .children.find((n: any) => n.type === "SvelteSnippetBlock");
    for (const param of snippet.params) {
      assert.strictEqual(param.typeAnnotation, undefined);
      assert.strictEqual(
        source.slice(...param.range),
        param.type === "ObjectPattern" ? "{ close }" : "second",
      );
    }
    const tokens = result.ast.tokens.filter(
      (t) => t.range[0] >= source.indexOf("{#snippet"),
    );
    for (const token of tokens) {
      assert.strictEqual(source.slice(...token.range), token.value);
    }
    assert.ok(
      result.ast.comments.some((c) => source.slice(...c.range) === "/* c */"),
    );
  });
});

describeSvelte5("function bindings on a component", () => {
  // The getter on the left of a function binding is only evaluated by Svelte.
  const UNUSED_COMMA_LEFT_SIDE = 2695;
  const component = `<script lang="ts">
  let {
    value = $bindable(),
    choice = $bindable(),
    pair = $bindable(),
  }: { value: string; choice?: "x" | "y"; pair?: [number, number] } = $props();
</script>`;
  for (const { name, template, errors } of [
    {
      name: "types the setter parameter from the getter",
      template: `<Foo bind:value={() => current, (next) => (current = next.trim())} />`,
      errors: [],
    },
    {
      name: "types the setter parameter from a getter narrower than the prop",
      template: `<Foo bind:value={() => mode, (next) => (mode = next)} />`,
      errors: [],
    },
    {
      name: "keeps a literal type the getter returns when the prop has it",
      template: `<Foo bind:choice={() => "x", (next) => (choice = next)} />`,
      errors: [],
    },
    {
      name: "keeps a tuple type the getter returns when the prop has it",
      template: `<Foo bind:pair={() => [1, 2], (next) => (pair = next)} />`,
      errors: [],
    },
    {
      name: "rejects misuse of the setter parameter",
      template: `<Foo bind:value={() => current, (next) => (count = next)} />`,
      errors: [2322],
    },
    {
      name: "types the setter parameter from the bound prop for a null getter",
      template: `<Foo bind:value={null, (next) => (count = next)} />`,
      errors: [2322],
    },
    {
      name: "leaves a prop the component does not declare untyped for a null getter",
      template: `<Foo value="" bind:other={null, (next) => next.anything()} />`,
      errors: [],
    },
  ]) {
    it(name, () => {
      const diagnostics = realResolutionDiagnostics(
        component,
        "let current = ''; let count = 0; void count; let mode: 'a' | 'b' = 'a'; void mode; let choice: 'x' | 'y' = 'x'; void choice; let pair: [number, number] = [0, 0]; void pair;",
        { template },
      ).filter((d) => d.code !== UNUSED_COMMA_LEFT_SIDE);
      assert.deepStrictEqual(
        diagnostics.map((d) => d.code),
        errors,
        diagnostics
          .map((d) => ts.flattenDiagnosticMessageText(d.messageText, " "))
          .join("\n"),
      );
    });
  }
});

describeSvelte5(
  "generic component type arguments inferred from attributes",
  () => {
    const inlineComponent = `<script lang="ts" generics="T extends Record<string, unknown>">
  import type { Snippet } from "svelte";
  let { rows, row, onselect, selected = $bindable() }: {
    rows: T[];
    row?: Snippet<[T]>;
    onselect?: (item: T) => void;
    selected?: T;
  } = $props();
</script>`;
    // Local types naming the generics must see the inferred type arguments too.
    const interfaceComponent = `<script lang="ts" generics="T extends Record<string, unknown>">
  import type { Snippet } from "svelte";
  type Row = T
  export interface Props {
    rows: Row[];
    row?: Snippet<[T]>;
    onselect?: (item: T) => void;
    selected?: T;
  }
  let { rows, row, onselect, selected = $bindable() }: Props = $props();
</script>`;
    const consumer = `const users = [{ name: "a", age: 1 }];
let picked: { name: string; age: number } | undefined;
void picked;`;
    for (const { name, template, errors } of [
      {
        name: "types snippet parameters with the inferred type argument",
        template: `<Foo rows={users}>
  {#snippet row(user)}{user.name.toUpperCase()}{user.age.toFixed(0)}{/snippet}
</Foo>`,
        errors: [],
      },
      {
        name: "rejects misuse of a parameter typed by inference",
        template: `<Foo rows={users}>
  {#snippet row(user)}{user.missing}{/snippet}
</Foo>`,
        errors: [2339],
      },
      {
        name: "types callback attributes with the inferred type argument",
        template: `<Foo rows={users} onselect={(item) => item.name.toUpperCase()} />`,
        errors: [],
      },
      {
        name: "types function binding setters with the inferred type argument",
        template: `<Foo rows={users} bind:selected={() => picked, (next) => (picked = next)} />`,
        errors: [],
      },
      {
        name: "infers from a spread attribute",
        template: `<Foo {...{ rows: users }}>
  {#snippet row(user)}{user.missing}{/snippet}
</Foo>`,
        errors: [2339],
      },
      {
        name: "falls back to the constraint without inferable attributes",
        template: `<Foo rows={undefined!} onselect={() => {}}>
  {#snippet row(user)}{String(user.anything)}{/snippet}
</Foo>`,
        errors: [],
      },
    ]) {
      for (const [style, component] of [
        ["inline props type", inlineComponent],
        ["local props interface", interfaceComponent],
      ]) {
        it(`${name} (${style})`, () => {
          const diagnostics = realResolutionDiagnostics(component, consumer, {
            template,
          }).filter((d) => d.code !== 2695);
          assert.deepStrictEqual(
            diagnostics.map((d) => d.code),
            errors,
            diagnostics
              .map((d) => ts.flattenDiagnosticMessageText(d.messageText, " "))
              .join("\n"),
          );
        });
      }
    }

    it("infers from text and boolean attributes as svelte2tsx does", () => {
      const component = `<script lang="ts" generics="T extends string, B extends boolean = false">
  import type { Snippet } from "svelte";
  let { variant, flag, children }: {
    variant: T;
    flag?: B;
    children?: Snippet<[T, B]>;
  } = $props();
</script>`;
      for (const [template, errors] of [
        [
          `<Foo variant="primary" flag>
  {#snippet children(v, f)}{((x: "primary", y: true) => x)(v, f)}{/snippet}
</Foo>`,
          [],
        ],
        [
          `<Foo variant="a&amp;b">
  {#snippet children(v)}{((x: "a&b") => x)(v)}{/snippet}
</Foo>`,
          [],
        ],
        // Text mixed with an expression is not a literal.
        [
          `<Foo variant="a{"b"}">
  {#snippet children(v)}{((x: "ab") => x)(v)}{/snippet}
</Foo>`,
          [2345],
        ],
      ] as const) {
        const diagnostics = realResolutionDiagnostics(component, "", {
          template,
        }).filter((d) => d.code !== 2695);
        assert.deepStrictEqual(
          diagnostics.map((d) => d.code),
          errors,
          diagnostics
            .map((d) => ts.flattenDiagnosticMessageText(d.messageText, " "))
            .join("\n"),
        );
      }
    });

    it("infers literal types for a `const` type parameter", () => {
      const template = `<Foo items={["a", "b"]}>
  {#snippet children(item)}{((x: "a" | "b") => x)(item)}{/snippet}
</Foo>`;
      for (const [modifier, errors] of [
        ["const ", []],
        // Without the modifier, `T` is inferred as `string[]`.
        ["", [2345]],
      ] as const) {
        const component = `<script lang="ts" generics="${modifier}T extends readonly string[]">
  import type { Snippet } from "svelte";
  let { items, children }: { items: T; children?: Snippet<[T[number]]> } = $props();
</script>`;
        const diagnostics = realResolutionDiagnostics(component, "", {
          template,
        }).filter((d) => d.code !== 2695);
        assert.deepStrictEqual(
          diagnostics.map((d) => d.code),
          errors,
          diagnostics
            .map((d) => ts.flattenDiagnosticMessageText(d.messageText, " "))
            .join("\n"),
        );
      }
    });

    it("does not pass `bind:this` as a prop", () => {
      const template = `<Foo rows={users} bind:this={ref} />`;
      const translated = translate(
        `<script lang="ts">
  import Foo from "./Foo.svelte";
  const users = [{ name: "a" }];
  let ref: unknown;
</script>
${template}`,
      );
      const call = /\.m\(\{(.*?)\}\);/.exec(translated)?.[1];
      assert.strictEqual(call, `"rows":(users)`, translated);
    });

    it("leaves no trace of the props scope in the generic component's scopes", () => {
      const result = parseComponent(interfaceComponent);
      const scopeManager = result.scopeManager;
      assert.ok(
        scopeManager.scopes.every(
          (scope) =>
            scope.block.type !== "FunctionDeclaration" ||
            !scope.block.id?.name.startsWith("$_genericPropsScope"),
        ),
      );
      const variables = scopeManager.scopes.flatMap((scope) => scope.variables);
      for (const name of ["Row", "Props"]) {
        const declared = variables.filter((v) => v.name === name);
        assert.strictEqual(declared.length, 1, name);
        // `Row` is read once by `Props`; `Props` once by the `$props()` binding.
        assert.strictEqual(declared[0].references.length, 1, name);
      }
    });

    it("leaves no trace of the inference statement in the AST or scopes", () => {
      const source = `<script lang="ts">
  import Foo from "./Foo.svelte";
  const users = [{ name: "a" }];
</script>
<Foo rows={users} />`;
      const result = parseComponent(source);
      const names = result.scopeManager.scopes.flatMap((scope) => [
        ...scope.variables.map((v) => v.name),
        ...scope.references.map((r) => r.identifier.name),
      ]);
      assert.ok(
        names.every((n) => !n.startsWith("$_genericProps")),
        names.join(", "),
      );
      const users = [
        ...result.scopeManager.globalScope!.childScopes.flatMap(
          (s) => s.variables,
        ),
        ...result.scopeManager.globalScope!.variables,
      ].find((v) => v.name === "users");
      // Only the attribute reads `users`; the inference statement adds nothing.
      assert.strictEqual(users?.references.filter((r) => !r.init).length, 1);
      assert.ok(
        result.ast.tokens.every((t) => source.slice(...t.range) === t.value),
      );
    });
  },
);

describeSvelte5("generic component used as a type", () => {
  const component = `<script lang="ts" generics="T extends { id: string }">
  interface Props {
    items: T[];
  }
  let { items }: Props = $props();
  export function clear(): void {}
</script>
<p>{items.length}</p>`;
  for (const { name, consumer, errors, generics, template } of [
    {
      name: "accepts type arguments",
      consumer: `type Row = { id: string; name: string };
let generator: Foo<Row> | undefined;
generator?.clear();
const props: import("svelte").ComponentProps<Foo<Row>> = { items: [{ id: "a", name: "b" }] };
void props;`,
      errors: [],
    },
    {
      name: "types the props with the type arguments",
      consumer: `type Row = { id: string; name: string };
const props: import("svelte").ComponentProps<Foo<Row>> = { items: [{ id: "a" }] };
void props;`,
      errors: [2741],
    },
    {
      name: "keeps the bare name valid through defaults",
      consumer: `let generator: Foo | undefined;
generator?.clear();`,
      errors: [],
    },
    {
      name: "rejects a type argument violating the constraint",
      consumer: `let generator: Foo<number> | undefined;
void generator;`,
      errors: [2344],
    },
    {
      name: "is usable in a component script",
      consumer: `type Row = { id: string; name: string };
const rows: Row[] = [];
let generator = $state<Foo<Row>>();
const reset = () => generator?.clear();
void reset;`,
      template: `<Foo items={rows} />`,
      errors: [],
    },
    {
      name: "keeps the bare name valid when a constraint reads a later parameter",
      generics: "T extends U, U extends { id: string }",
      consumer: `let generator: Foo | undefined;
const props: import("svelte").ComponentProps<Foo<{ id: "a" }, { id: string }>> = { items: [{ id: "a" }] };
const bad: import("svelte").ComponentProps<Foo<{ id: "a" }, { id: string }>> = { items: [1] };
void generator;
void props;
void bad;`,
      errors: [2322],
    },
    {
      name: "keeps the bare name typed when a constraint reads its own parameter",
      generics: "T extends { id: string; children?: T[] }",
      consumer: `let generator: Foo | undefined;
const bad: import("svelte").ComponentProps<Foo> = { items: [1] };
void generator;
void bad;`,
      errors: [2322],
    },
    {
      name: "keeps a default written in the attribute",
      generics: "T extends { id: string } = { id: string; name: string }",
      consumer: `const props: import("svelte").ComponentProps<Foo> = { items: [{ id: "a" }] };
void props;`,
      errors: [2741],
    },
  ] as {
    name: string;
    consumer: string;
    errors: number[];
    generics?: string;
    template?: string;
  }[]) {
    it(name, () => {
      const diagnostics = realResolutionDiagnostics(
        generics == null
          ? component
          : component.replace(/generics="[^"]*"/u, `generics="${generics}"`),
        consumer,
        { template },
      );
      assert.deepStrictEqual(
        diagnostics.map((d) => d.code),
        errors,
        diagnostics
          .map((d) => ts.flattenDiagnosticMessageText(d.messageText, " "))
          .join("\n"),
      );
    });
  }
});

describe("bindings as writes", () => {
  const component = `<script lang="ts">
  export let value = "";
</script>
<p>{value}</p>`;
  for (const { name, script, template } of [
    {
      name: "keeps a bound element variable unnarrowed in closures",
      script: `let el: HTMLDivElement | null = null;
const focus = () => el?.focus();
void focus;`,
      template: `<div bind:this={el}></div>`,
    },
    {
      name: "keeps a bound value variable unnarrowed in closures",
      script: `let text: string | null = null;
const shout = () => text?.toUpperCase();
void shout;`,
      template: `<input bind:value={text} />`,
    },
    {
      name: "keeps a variable bound inside a block unnarrowed in closures",
      script: `let el: HTMLDivElement | null = null;
const show = Math.random() > 0.5;
const focus = () => el?.focus();
void focus;`,
      template: `{#if show}<p></p>{:else}<div bind:this={el}></div>{/if}`,
    },
  ]) {
    it(name, () => {
      const diagnostics = realResolutionDiagnostics(component, script, {
        template,
      });
      assert.deepStrictEqual(
        diagnostics.map((d) => d.code),
        [],
        diagnostics
          .map((d) => ts.flattenDiagnosticMessageText(d.messageText, " "))
          .join("\n"),
      );
    });
  }

  it("leaves no trace of the binding write in the AST or scopes", () => {
    const source = `<script lang="ts">
  let el: HTMLDivElement | null = null;
</script>
<div bind:this={el}></div>`;
    const result = parseComponent(source);
    const el = result.scopeManager.scopes
      .flatMap((scope) => scope.variables)
      .find((v) => v.name === "el");
    // Only the declaration's initialization and the directive itself.
    assert.deepStrictEqual(
      el?.references.map((r) => [r.init ?? false, r.isWrite()]),
      [
        [true, true],
        [false, true],
      ],
    );
    assert.ok(
      result.ast.tokens.every((t) => source.slice(...t.range) === t.value),
    );
  });
});

describeSvelte5("bindings as writes and `bind:this` function bindings", () => {
  const component = `<script lang="ts">
  let { value = $bindable("") }: { value?: string } = $props();
  export function open(): void {}
</script>
<p>{value}</p>`;
  for (const { name, script, template, errors } of [
    {
      name: "keeps a bound `$state` variable unnarrowed in closures",
      script: `let el: HTMLDivElement | null = $state(null);
const focus = () => el?.focus();
void focus;`,
      template: `<div bind:this={el}></div>`,
      errors: [],
    },
    {
      name: "keeps a bound component instance unnarrowed in closures",
      script: `let foo: ReturnType<typeof Foo> | null = $state(null);
const open = () => foo?.open();
void open;`,
      template: `<Foo bind:this={foo} />`,
      errors: [],
    },
    {
      name: "keeps a bound prop variable unnarrowed in closures",
      script: `let text: string | undefined = $state(undefined);
const shout = () => text?.toUpperCase();
void shout;`,
      template: `<Foo bind:value={text} />`,
      errors: [],
    },
    {
      name: "keeps a variable bound inside a snippet unnarrowed in closures",
      script: `let el: HTMLDivElement | null = $state(null);
const focus = () => el?.focus();
void focus;`,
      template: `{#snippet row()}<div bind:this={el}></div>{/snippet}{@render row()}`,
      errors: [],
    },
    {
      name: "types the `bind:this` setter of an HTML element",
      script: `let el: HTMLInputElement | null = $state(null);`,
      template: `<input bind:this={() => el, (next) => (el = next)} />`,
      errors: [],
    },
    {
      name: "types the `bind:this` setter of an SVG element",
      script: `let el: SVGSVGElement | null = $state(null);`,
      template: `<svg bind:this={() => el, (next) => (el = next)}></svg>`,
      errors: [],
    },
    {
      name: "types the `bind:this` setter of a component",
      script: `let foo: ReturnType<typeof Foo> | null = $state(null);`,
      template: `<Foo bind:this={() => foo, (next) => (foo = next)} />`,
      errors: [],
    },
    {
      name: "rejects misuse of a `bind:this` setter parameter",
      script: `let foo: ReturnType<typeof Foo> | null = $state(null);`,
      template: `<Foo bind:this={() => foo, (next) => next?.missing()} />`,
      errors: [2339],
    },
    {
      name: "types the setter of an HTML element binding from the getter",
      script: `let text = $state("");`,
      template: `<input bind:value={() => text, (next) => (text = next.trim())} />`,
      errors: [],
    },
    {
      name: "rejects misuse of an HTML element binding setter parameter",
      script: `let text = $state(""); let count = $state(0); void count;`,
      template: `<input bind:value={() => text, (next) => (count = next)} />`,
      errors: [2322],
    },
    {
      name: "types the setter of a special element binding from the getter",
      script: `let y = $state(0);`,
      template: `<svelte:window bind:scrollY={() => y, (next) => (y = next.toFixed().length)} />`,
      errors: [],
    },
    {
      name: "leaves the setter of a readonly binding with a `null` getter untyped",
      script: `let width = $state(0); void width;`,
      template: `<div bind:clientWidth={null, (next) => next.anything()}></div>`,
      errors: [],
    },
  ]) {
    it(name, () => {
      const diagnostics = realResolutionDiagnostics(component, script, {
        template,
      }).filter((d) => d.code !== 2695);
      assert.deepStrictEqual(
        diagnostics.map((d) => d.code),
        errors,
        diagnostics
          .map((d) => ts.flattenDiagnosticMessageText(d.messageText, " "))
          .join("\n"),
      );
    });
  }
});

describeSvelte5(
  "discriminated union props selected by static attributes",
  () => {
    const component = `<script lang="ts">
  type Props =
    | { mode: "single"; upload: (file: File) => void }
    | { mode: "multiple"; upload: (files: File[]) => void };
  let { mode, upload }: Props = $props();
</script>
<p>{mode}{typeof upload}</p>`;
    for (const { name, consumer, template, errors } of [
      {
        name: "types a callback from the selected member",
        consumer: ``,
        template: `<Foo mode="single" upload={(file) => file.name.toUpperCase()} />`,
        errors: [],
      },
      {
        name: "rejects misuse of a parameter typed by the selected member",
        consumer: ``,
        template: `<Foo mode="multiple" upload={(files) => files.name} />`,
        errors: [2339],
      },
      {
        name: "selects a member by a literal expression value",
        consumer: ``,
        template: `<Foo mode={"multiple"} upload={(files) => files.name} />`,
        errors: [2339],
      },
      {
        name: "keeps the union when the discriminant is an expression",
        consumer: `const mode = "single" as "single" | "multiple";`,
        template: `<Foo {mode} upload={(file) => file} />`,
        errors: [7006],
      },
      {
        name: "keeps the declared props when no member matches",
        consumer: ``,
        template: `<Foo mode="zip" upload={(file) => file} />`,
        errors: [7006],
      },
    ]) {
      it(name, () => {
        const diagnostics = realResolutionDiagnostics(component, consumer, {
          template,
        });
        assert.deepStrictEqual(
          diagnostics.map((d) => d.code),
          errors,
          diagnostics
            .map((d) => ts.flattenDiagnosticMessageText(d.messageText, " "))
            .join("\n"),
        );
      });
    }
  },
);

describeSvelte5("props declared as a union of large members", () => {
  const compilerOptions: ts.CompilerOptions = {
    paths: {
      svelte: [svelteTypesPath],
      "svelte/elements": [
        path.join(
          path.dirname(require2.resolve("svelte/package.json")),
          "elements.d.ts",
        ),
      ],
    },
  };
  // Svelte's own `Component` type takes `keyof` of the props too, so the
  // component ships a declaration, as a package built with `svelte-package`.
  const realDeclaration = `import type { Component, Snippet } from "svelte";
import type {
  HTMLInputAttributes,
  HTMLTextareaAttributes,
} from "svelte/elements";
type User = { name: string };
type Shared = {
  items: User[];
  render: Snippet<[{ item: User; reset: () => void }]>;
  onpick?: (item: User) => void;
};
type Props =
  | (Shared & {
      multiline?: false;
      suffix?: Snippet<[number]>;
      hint?: Snippet<[number]>;
      onlimit?: (length: number) => void;
      selection?: [number, number];
    } & HTMLInputAttributes)
  | (Shared & {
      multiline: true;
      footer?: Snippet<[string[]]>;
      hint?: Snippet<[string]>;
      onresizeend?: (rows: number) => void;
    } & HTMLTextareaAttributes);
declare const Foo: Component<Props, {}, "selection">;
export default Foo;
`;
  const consumer = `const users = [{ name: "a" }];`;
  for (const { name, template, errors } of [
    {
      name: "types snippet parameters from a prop every member declares",
      template: `<Foo items={users}>
  {#snippet render({ item, reset })}{item.name.toUpperCase()}{reset()}{/snippet}
</Foo>`,
      errors: [],
    },
    {
      name: "rejects misuse of a snippet parameter typed from every member",
      template: `<Foo items={users}>
  {#snippet render({ item, reset })}{item.missing}{reset(1)}{/snippet}
</Foo>`,
      errors: [2339, 2554],
    },
    {
      name: "types snippet parameters from a prop only one member declares",
      template: `<Foo items={users} render={undefined!}>
  {#snippet suffix(length)}{length.toFixed(0)}{/snippet}
  {#snippet footer(lines)}{lines.join("")}{/snippet}
</Foo>`,
      errors: [],
    },
    {
      name: "rejects misuse of a snippet parameter typed from one member",
      template: `<Foo items={users} render={undefined!}>
  {#snippet suffix(length)}{length.missing}{/snippet}
  {#snippet footer(lines)}{lines.missing}{/snippet}
</Foo>`,
      errors: [2339, 2339],
    },
    {
      name: "types snippet parameters from a prop the members declare differently",
      template: `<Foo items={users} render={undefined!}>
  {#snippet hint(value)}{String(value)}{/snippet}
</Foo>`,
      errors: [],
    },
    {
      name: "rejects misuse of a snippet parameter the members declare differently",
      template: `<Foo items={users} render={undefined!}>
  {#snippet hint(value)}{value.missing}{/snippet}
</Foo>`,
      errors: [2339],
    },
    {
      name: "leaves a snippet no member declares as `any`",
      template: `<Foo items={users} render={undefined!}>
  {#snippet extra(value)}{value.anything()}{/snippet}
</Foo>`,
      errors: [],
    },
    {
      name: "types a callback attribute from a prop every member declares",
      template: `<Foo items={users} render={undefined!} onpick={(user) => user.name.toUpperCase()} />`,
      errors: [],
    },
    {
      name: "rejects misuse of a callback parameter typed from every member",
      template: `<Foo items={users} render={undefined!} onpick={(user) => user.missing} />`,
      errors: [2339],
    },
    {
      name: "types a callback attribute from a prop only one member declares",
      template: `<Foo items={users} render={undefined!} onlimit={(length) => length.toFixed(0)} onresizeend={(rows) => rows.toFixed(0)} />`,
      errors: [],
    },
    {
      name: "rejects misuse of a callback parameter typed from one member",
      template: `<Foo items={users} render={undefined!} onlimit={(length) => length.missing} onresizeend={(rows) => rows.missing} />`,
      errors: [2339, 2339],
    },
    {
      name: "leaves a callback attribute no member declares untyped",
      template: `<Foo items={users} render={undefined!} onmissing={(value) => value} />`,
      errors: [7006],
    },
    {
      name: "types a function binding setter from a prop one member declares",
      template: `<Foo items={users} render={undefined!} bind:selection={null, (next) => next?.[0].toFixed(0)} />`,
      errors: [],
    },
    {
      name: "rejects misuse of a function binding setter parameter",
      template: `<Foo items={users} render={undefined!} bind:selection={null, (next) => next?.missing} />`,
      errors: [2339],
    },
    {
      name: "takes a prop only from the members the static attributes select",
      template: `<Foo multiline items={users} render={undefined!} onlimit={(length) => length} onresizeend={(rows) => rows.toFixed(0)}>
  {#snippet footer(lines)}{lines.join("")}{/snippet}
</Foo>`,
      errors: [7006],
    },
    {
      name: "types an event handler from the member the static attributes select",
      template: `<Foo multiline items={users} render={undefined!} oninput={(event) => event.currentTarget.rows.toFixed(0)} />`,
      errors: [],
    },
    {
      name: "rejects misuse of an event handler typed by the selected member",
      template: `<Foo multiline items={users} render={undefined!} oninput={(event) => event.currentTarget.missing} />`,
      errors: [2339],
    },
    {
      name: "types a snippet from the member the static attributes select",
      template: `<Foo multiline items={users} render={undefined!}>
  {#snippet hint(value)}{value.toUpperCase()}{/snippet}
</Foo>`,
      errors: [],
    },
  ]) {
    it(name, () => {
      const diagnostics = realResolutionDiagnostics(`<p></p>`, consumer, {
        template,
        realDeclaration,
        compilerOptions,
      }).filter((d) => d.code !== 2695);
      assert.deepStrictEqual(
        diagnostics.map((d) => d.code).sort((a, b) => a - b),
        errors,
        diagnostics
          .map((d) => ts.flattenDiagnosticMessageText(d.messageText, " "))
          .join("\n"),
      );
    });
  }
});

describe("props declared by some members of a union", () => {
  for (const [style, component] of [
    [
      "legacy component",
      `<script lang="ts">
  type $$Props =
    | { mode: "single"; upload: (file: File) => void; onvalue: (value: string) => void }
    | { mode: "multiple"; upload: (files: File[]) => void; onvalue: (value: string) => void; onlimit: (length: number) => void };
  export let mode: $$Props["mode"];
  export let upload: $$Props["upload"];
</script>
<p>{mode}{typeof upload}</p>`,
    ],
    ...(svelteVersion.gte(5)
      ? [
          [
            "runes component",
            `<script lang="ts">
  type Props =
    | { mode: "single"; upload: (file: File) => void; onvalue: (value: string) => void }
    | { mode: "multiple"; upload: (files: File[]) => void; onvalue: (value: string) => void; onlimit: (length: number) => void };
  let props: Props = $props();
</script>
<p>{props.mode}</p>`,
          ],
        ]
      : []),
  ]) {
    // Svelte 3/4 markup cannot contain TypeScript, so the callbacks are plain JS.
    for (const { name, template, errors } of [
      {
        name: "types a callback from a prop every member declares",
        template: `<Foo onvalue={(value) => value.toUpperCase()} />`,
        errors: [],
      },
      {
        name: "rejects misuse of a callback parameter typed from every member",
        template: `<Foo onvalue={(value) => value.missing} />`,
        errors: [2339],
      },
      {
        name: "types a callback from a prop only one member declares",
        template: `<Foo onlimit={(length) => length.toFixed(0)} />`,
        errors: [],
      },
      {
        name: "rejects misuse of a callback parameter typed from one member",
        template: `<Foo onlimit={(length) => length.missing} />`,
        errors: [2339],
      },
      {
        name: "types a callback from a prop only the selected member declares",
        template: `<Foo mode="multiple" onlimit={(length) => length.toFixed(0)} />`,
        errors: [],
      },
      {
        name: "leaves a prop the selected member does not declare untyped",
        template: `<Foo mode="single" onlimit={(length) => length} />`,
        errors: [7006],
      },
      {
        name: "leaves a callback no member declares untyped",
        template: `<Foo onmissing={(value) => value} />`,
        errors: [7006],
      },
    ]) {
      it(`${name} (${style})`, () => {
        const diagnostics = realResolutionDiagnostics(component, ``, {
          template,
        });
        assert.deepStrictEqual(
          diagnostics.map((d) => d.code).sort((a, b) => a - b),
          errors,
          diagnostics
            .map((d) => ts.flattenDiagnosticMessageText(d.messageText, " "))
            .join("\n"),
        );
      });
    }
  }
});

describe("discriminated union props selected by static attributes (legacy component)", () => {
  // Svelte 3/4 markup cannot contain TypeScript, so the callbacks are plain JS.
  const component = `<script lang="ts">
  type $$Props =
    | { mode: "single"; upload: (file: File) => void }
    | { mode: "multiple"; upload: (files: File[]) => void };
  export let mode: $$Props["mode"];
  export let upload: $$Props["upload"];
</script>
<p>{mode}{typeof upload}</p>`;
  for (const { name, template, errors } of [
    {
      name: "types a callback from the selected member",
      template: `<Foo mode="single" upload={(file) => file.size} />`,
      errors: [],
    },
    {
      name: "rejects misuse of a parameter typed by the selected member",
      template: `<Foo mode="multiple" upload={(files) => files.name} />`,
      errors: [2339],
    },
  ]) {
    it(name, () => {
      const diagnostics = realResolutionDiagnostics(component, ``, {
        template,
      });
      assert.deepStrictEqual(
        diagnostics.map((d) => d.code),
        errors,
        diagnostics
          .map((d) => ts.flattenDiagnosticMessageText(d.messageText, " "))
          .join("\n"),
      );
    });
  }
});

describeSvelte5("narrowing inside `{#each}` blocks", () => {
  const component = `<script lang="ts">
  let { value }: { value?: string } = $props();
</script>
<p>{value}</p>`;
  const consumer = `type A = { kind: "a"; list: string[] };
type B = { kind: "b"; count: number };
let { holder }: { holder: { node: A | B } } = $props();
const rows = [{ id: "a", name: "b" }];
let current = $state<A | B>({ kind: "b", count: 0 });
function reset() {
  current = { kind: "b", count: 0 };
}
let mixed: string | number = $state(1);
const maybe: (string | null)[] = [];
void holder;
void rows;
void reset;
void maybe;`;
  for (const { name, template, errors, compilerOptions } of [
    {
      name: "keeps the narrowing of a property path",
      template: `{#if holder.node.kind === "a"}
  {#each holder.node.list as entry, i (i)}{holder.node.list[i].toUpperCase()}{entry.toUpperCase()}{/each}
{/if}`,
      errors: [],
    },
    {
      name: "keeps the narrowing of a reassigned variable",
      template: `{#if current.kind === "a"}
  {#each current.list as entry, i}{current.list[i].toUpperCase()}{entry.toUpperCase()}{/each}
{/if}`,
      errors: [],
    },
    {
      name: "types the context and index",
      template: `{#each rows as row, i (row.id)}{row.name.toUpperCase()}{i.toFixed()}{/each}`,
      errors: [],
    },
    {
      name: "rejects misuse of the context",
      template: `{#each rows as row}{row.missing}{/each}`,
      errors: [2339],
    },
    {
      name: "types the index as a number rather than a literal",
      template: `{#each rows as row, i}{((one: 1) => one)(i)}{row.id}{/each}`,
      errors: [2345],
    },
    {
      name: "types a destructured context",
      template: `{#each rows as { id, name } (id)}{name.toUpperCase()}{/each}`,
      errors: [],
    },
    {
      name: "types the index without a context",
      template: `{#each { length: 3 }, i}{i.toFixed()}{/each}`,
      errors: [],
    },
    {
      name: "types the context from a sequence expression",
      template: `{#each (reset(), rows) as row}{row.name.toUpperCase()}{/each}`,
      errors: [],
    },
    {
      name: "keeps a nullable element",
      template: `{#each maybe as m}{m.length}{/each}`,
      errors: [18047],
    },
    {
      name: "does not add undefined to the context with noUncheckedIndexedAccess",
      template: `{#each rows as row}{row.name.toUpperCase()}{/each}`,
      errors: [],
      compilerOptions: { noUncheckedIndexedAccess: true },
    },
    {
      name: "does not narrow after the block by an assignment in the body",
      template: `{#if typeof mixed === "number"}
  {#each rows as row (row.id)}{(mixed = row.name)}{/each}
  {((v: string) => v)(mixed)}{((v: number) => v)(mixed)}
{/if}`,
      errors: [2345, 2345],
    },
  ] as {
    name: string;
    template: string;
    errors: number[];
    compilerOptions?: ts.CompilerOptions;
  }[]) {
    it(name, () => {
      const diagnostics = realResolutionDiagnostics(component, consumer, {
        template,
        compilerOptions,
      });
      assert.deepStrictEqual(
        diagnostics.map((d) => d.code),
        errors,
        diagnostics
          .map((d) => ts.flattenDiagnosticMessageText(d.messageText, " "))
          .join("\n"),
      );
    });
  }

  it("leaves no trace of the typing arguments in the AST or scopes", () => {
    const source = `<script lang="ts">
  const rows = [{ id: "a" }];
</script>
{#each rows /* c */ as row, i (row.id)}{row.id}{i}{/each}`;
    const result = parseComponent(source);
    const variables = result.scopeManager.scopes.flatMap(
      (scope) => scope.variables,
    );
    const rows = variables.find((v) => v.name === "rows");
    // The initialization and the `{#each}` expression.
    assert.strictEqual(rows?.references.length, 2);
    assert.strictEqual(
      result.scopeManager.globalScope!.through.some(
        (r) => r.identifier.name === "Array",
      ),
      false,
    );
    assert.ok(
      result.ast.tokens.every((t) => source.slice(...t.range) === t.value),
    );
    assert.deepStrictEqual(
      result.ast.comments.map((c) => source.slice(...c.range)),
      ["/* c */"],
    );
  });
});
