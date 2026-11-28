import { describe, it } from "node:test";
import assert from "assert";
import fs from "fs";
import os from "os";
import path from "path";
import { createRequire } from "module";
import { pathToFileURL } from "url";
import { spawnSync } from "child_process";

// The `ts.sys` hook is installed when the parser is imported, so each mode
// runs in its own process. These tests run real ESLint against small projects.

const ENV_FLAG = "SVELTE_ESLINT_PARSER_EXPERIMENTAL_TS_SYS_HOOK";
// `undefined` is the default: the variable is not set.
type Flag = string | undefined;

const require = createRequire(import.meta.url);
const sveltePackageJson = require("svelte/package.json");
const svelteTypesPath = path.join(
  path.dirname(require.resolve("svelte/package.json")),
  sveltePackageJson.types ??
    sveltePackageJson.exports?.["."]?.types ??
    "types/index.d.ts",
);
const urls = {
  parser: new URL("../../src/index.ts", import.meta.url).href,
  eslint: pathToFileURL(require.resolve("eslint")).href,
  tseslint: pathToFileURL(require.resolve("typescript-eslint")).href,
  typescript: pathToFileURL(require.resolve("typescript")).href,
  tsParser: pathToFileURL(require.resolve("@typescript-eslint/parser")).href,
};

function flagName(flag: Flag): string {
  return flag === undefined ? "default" : `${ENV_FLAG}=${flag}`;
}

/**
 * Run an ES module `script` in a fresh Node process with the given flag. The
 * script is a file, not `--eval`, since ESLint's worker threads inherit the
 * Node.js options and reject `--input-type`. Import packages by URL.
 */
function runChild(
  script: string,
  flag: Flag,
): { stdout: string; stderr: string } {
  // eslint-disable-next-line no-process-env -- each mode needs its own process
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env[ENV_FLAG];
  // typescript-eslint treats `CI=true` as a single run, which assumes files
  // never change. The tests that edit files are about long-lived processes.
  delete env.CI;
  if (flag !== undefined) env[ENV_FLAG] = flag;
  const scriptDir = makeTempDir("ts-sys-hook-script-");
  const scriptFile = path.join(scriptDir, "script.mjs");
  fs.writeFileSync(scriptFile, script);
  let child;
  try {
    child = spawnSync(process.execPath, ["--import", "tsx/esm", scriptFile], {
      encoding: "utf8",
      timeout: 120000,
      env,
    });
  } finally {
    fs.rmSync(scriptDir, { recursive: true, force: true });
  }
  assert.ifError(child.error);
  assert.strictEqual(
    child.status,
    0,
    `${flagName(flag)} failed:\n${child.stdout}\n${child.stderr}`,
  );
  return { stdout: child.stdout, stderr: child.stderr };
}

function lastJsonLine<T>(stdout: string): T {
  const lines = stdout.trim().split("\n");
  return JSON.parse(lines.at(-1)!) as T;
}

function makeTempDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}

const compilerOptions = {
  strict: true,
  module: "ESNext",
  moduleResolution: "Bundler",
  types: [],
  paths: { svelte: [svelteTypesPath] },
};

const TS_COMPONENT = '<script lang="ts">export let count: number;</script>\n';
const TS_IMPORTER =
  'import Foo from "./Foo.svelte";\nimport type { ComponentProps } from "svelte";\ndeclare const p: ComponentProps<Foo>;\nexport const v: number = p.count;\n';

describe("ts.sys hook modes", () => {
  // Setups that are not type-aware Svelte lint. The hook must not print
  // anything by default there. Only a TypeScript program can see the patch, so
  // results only change where one imports a component.
  const setups: Record<
    string,
    { files: Record<string, string>; config: string; importer?: string }
  > = {
    "JavaScript only": {
      files: {
        "Foo.svelte": "<script>let count = 0;</script>\n{count}{missing}\n",
      },
      config: `[{ files: ["**/*.svelte"], languageOptions: { parser: svelteParser }, rules: { "no-undef": "error" } }]`,
    },
    "TypeScript without project": {
      files: {
        "Foo.svelte":
          '<script lang="ts">let count: number = 0; let unused = 1;</script>\n{count}\n',
        "a.ts": "export const a: number = 1;\n",
      },
      config: `[
        { files: ["**/*.ts", "**/*.svelte"], languageOptions: { parser: tseslint.parser }, plugins: { "@typescript-eslint": tseslint.plugin }, rules: { "@typescript-eslint/no-unused-vars": "error" } },
        { files: ["**/*.svelte"], languageOptions: { parser: svelteParser, parserOptions: { parser: tseslint.parser } } },
      ]`,
    },
    // Type-aware lint of `.ts` files, while `.svelte` files are not type-aware.
    // The hook still resolves `./Foo.svelte` in `a.ts` to the real types.
    "project without .svelte in extraFileExtensions": {
      importer: "a.ts",
      files: {
        "Foo.svelte": TS_COMPONENT,
        "a.ts": TS_IMPORTER,
        "tsconfig.json": JSON.stringify({ compilerOptions, include: ["./*"] }),
      },
      config: `[
        { files: ["**/*.ts", "**/*.svelte"], languageOptions: { parser: tseslint.parser, parserOptions: { project: "./tsconfig.json", tsconfigRootDir: dir } }, plugins: { "@typescript-eslint": tseslint.plugin }, rules: { "@typescript-eslint/no-unsafe-assignment": "error" } },
        { files: ["**/*.svelte"], languageOptions: { parser: svelteParser, parserOptions: { parser: tseslint.parser } } },
      ]`,
    },
  };

  function lintSetup(
    files: Record<string, string>,
    config: string,
    flag: Flag,
  ): {
    stderr: string;
    patched: boolean;
    results: { file: string; messages: unknown[][] }[];
  } {
    const dir = makeTempDir("ts-sys-hook-mode-");
    try {
      writeFiles(dir, files);
      const { stdout, stderr } = runChild(
        `
        import fs from "node:fs";
        import path from "node:path";
        import { createRequire } from "node:module";
        import { ESLint } from ${JSON.stringify(urls.eslint)};
        import tseslint from ${JSON.stringify(urls.tseslint)};
        import * as svelteParser from ${JSON.stringify(urls.parser)};
        const dir = ${JSON.stringify(dir)};
        const eslint = new ESLint({ cwd: dir, overrideConfigFile: true, overrideConfig: ${config} });
        const results = await eslint.lintFiles(["."]);
        // Whether the TypeScript in require.cache is patched: it rewrites a
        // \`.svelte\` subpath target in a package.json, whatever the parser options.
        const cached = Object.keys(createRequire(import.meta.url).cache).find((p) => p.endsWith(path.join("typescript", "lib", "typescript.js")));
        const probe = path.join(dir, "probe", "package.json");
        fs.mkdirSync(path.dirname(probe));
        fs.writeFileSync(probe, JSON.stringify({ exports: { "./Foo.svelte": "./Foo.svelte" } }));
        const patched = cached ? createRequire(import.meta.url)(cached).sys.readFile(probe) !== fs.readFileSync(probe, "utf8") : false;
        console.log(JSON.stringify({ patched, results: results.map((r) => ({ file: path.basename(r.filePath), messages: r.messages.map((m) => [m.ruleId, m.line, m.column, m.message]) })) }));
        `,
        flag,
      );
      return { stderr, ...lastJsonLine(stdout) };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  for (const [name, { files, config, importer }] of Object.entries(setups)) {
    it(`prints nothing by default: ${name}`, () => {
      const byDefault = lintSetup(files, config, undefined);
      assert.strictEqual(byDefault.stderr, "");
      const off = lintSetup(files, config, "0");
      assert.strictEqual(off.stderr, "");
      assert.strictEqual(off.patched, false);
      // `=1` explains why the hook cannot help with the `.svelte` files.
      const verbose = lintSetup(files, config, "1");
      assert.match(
        verbose.stderr,
        /\[svelte-eslint-parser:ts-sys-hook\] WARNING/u,
      );
      assert.doesNotMatch(verbose.stderr, /experimental/iu);
      assert.deepStrictEqual(byDefault.results, verbose.results);
      if (!importer) {
        assert.deepStrictEqual(byDefault.results, off.results);
        return;
      }

      // The importer sees `number` instead of the ambient module's `any`.
      function messages(results: typeof off.results) {
        return results.find((r) => r.file === importer)!.messages;
      }

      assert.deepStrictEqual(messages(byDefault.results), []);
      assert.strictEqual(
        messages(off.results)[0][0],
        "@typescript-eslint/no-unsafe-assignment",
      );
      assert.deepStrictEqual(
        byDefault.results.filter((r) => r.file !== importer),
        off.results.filter((r) => r.file !== importer),
      );
    });
  }

  it("patches TypeScript by default and does not with `=0`", () => {
    const { files, config } = setups["JavaScript only"];
    assert.strictEqual(lintSetup(files, config, undefined).patched, true);
    assert.strictEqual(lintSetup(files, config, "1").patched, true);
    assert.strictEqual(lintSetup(files, config, "0").patched, false);
  });

  it("warns about an unknown value and keeps the hook on", () => {
    const { files, config } = setups["JavaScript only"];
    const result = lintSetup(files, config, "false");
    assert.strictEqual(
      result.stderr,
      `[svelte-eslint-parser:ts-sys-hook] WARNING: ignoring ${ENV_FLAG}="false". Use 0 to turn the hook off or 1 to show its warnings. The hook stays on.\n`,
    );
    assert.strictEqual(result.patched, true);
    // An empty value is the same as not setting the variable.
    const empty = lintSetup(files, config, "");
    assert.strictEqual(empty.stderr, "");
    assert.strictEqual(empty.patched, true);
  });

  // `module.registerHooks` also applies to `require`, so it can hide the
  // installed TypeScript. It exists from Node.js 22.15.
  const hasRegisterHooks =
    typeof (
      require("module") as {
        registerHooks?: unknown;
      }
    ).registerHooks === "function";
  it(
    "prints nothing by default when typescript is not installed",
    { skip: !hasRegisterHooks },
    () => {
      const dir = makeTempDir("ts-sys-hook-no-ts-");
      try {
        writeFiles(dir, {
          "Foo.svelte": "<script>let count = 0;</script>\n{count}{missing}\n",
        });
        const script = `
        import { registerHooks } from "node:module";
        registerHooks({
          resolve(specifier, context, next) {
            if (specifier === "typescript" || specifier.startsWith("typescript/")) {
              throw Object.assign(new Error("Cannot find module '" + specifier + "'"), { code: "MODULE_NOT_FOUND" });
            }
            return next(specifier, context);
          },
        });
        const { ESLint } = await import(${JSON.stringify(urls.eslint)});
        const svelteParser = await import(${JSON.stringify(urls.parser)});
        const eslint = new ESLint({ cwd: ${JSON.stringify(dir)}, overrideConfigFile: true, overrideConfig: [{ files: ["**/*.svelte"], languageOptions: { parser: svelteParser }, rules: { "no-undef": "error" } }] });
        const [result] = await eslint.lintFiles(["."]);
        console.log(JSON.stringify(result.messages.map((m) => m.ruleId)));
      `;
        const byDefault = runChild(script, undefined);
        assert.strictEqual(byDefault.stderr, "");
        assert.deepStrictEqual(lastJsonLine(byDefault.stdout), ["no-undef"]);
        const verbose = runChild(script, "1");
        assert.match(verbose.stderr, /failed to load 'typescript'/u);
        assert.deepStrictEqual(lastJsonLine(verbose.stdout), ["no-undef"]);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("patches every TypeScript instance, including one loaded before the first parse", () => {
    const dir = makeTempDir("ts-sys-hook-instances-");
    try {
      const typescriptDir = path.dirname(
        path.dirname(require.resolve("typescript")),
      );
      // Two more copies: one loaded before the parser, one after it but before
      // the first parse, as when typescript-eslint is imported second.
      for (const copy of ["early", "late"]) {
        const target = path.join(dir, copy, "node_modules", "typescript");
        fs.mkdirSync(path.join(target, "lib"), { recursive: true });
        fs.copyFileSync(
          path.join(typescriptDir, "package.json"),
          path.join(target, "package.json"),
        );
        fs.copyFileSync(
          path.join(typescriptDir, "lib", "typescript.js"),
          path.join(target, "lib", "typescript.js"),
        );
      }
      writeFiles(dir, { "Foo.svelte": TS_COMPONENT });
      const script = `
        import fs from "node:fs";
        import path from "node:path";
        import { createRequire } from "node:module";
        import * as tsParser from ${JSON.stringify(urls.tsParser)};
        const dir = ${JSON.stringify(dir)};
        const load = (copy) => createRequire(path.join(dir, copy, "x.js"))("typescript");
        const early = load("early");
        const parser = await import(${JSON.stringify(urls.parser)});
        const late = load("late");
        const main = createRequire(${JSON.stringify(urls.typescript)})(${JSON.stringify(require.resolve("typescript"))});
        const file = path.join(dir, "Foo.svelte");
        parser.parseForESLint(fs.readFileSync(file, "utf8"), { filePath: file, parser: tsParser });
        const raw = fs.readFileSync(file, "utf8");
        console.log(JSON.stringify([early, late, main].map((ts) => ts.sys.readFile(file) !== raw)));
      `;
      assert.deepStrictEqual(lastJsonLine(runChild(script, undefined).stdout), [
        true,
        true,
        true,
      ]);
      assert.deepStrictEqual(lastJsonLine(runChild(script, "0").stdout), [
        false,
        false,
        false,
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // typescript-eslint-parser-for-extra-files translates `.svelte` imports with
  // svelte2tsx, which also gives event and slot types. The hook must not put
  // its companion in front of that, even after typescript-eslint read it.
  it("leaves `.svelte` imports to typescript-eslint-parser-for-extra-files", () => {
    const dir = makeTempDir("ts-sys-hook-extra-files-");
    try {
      writeFiles(dir, {
        "tsconfig.json": JSON.stringify({ compilerOptions, include: ["./*"] }),
        "Foo.svelte":
          "<script lang=\"ts\">\n  import { createEventDispatcher } from 'svelte';\n  const emit = createEventDispatcher<{ foo: number }>();\n  emit('foo', 1);\n</script>\n",
        "a.ts": 'import Foo from "./Foo.svelte";\nexport { Foo };\n',
        "Bar.svelte":
          '<script lang="ts">\n  import Foo from "./Foo.svelte";\n</script>\n<Foo on:foo={(e) => e.detail} />\n',
      });
      const script = `
        import fs from "node:fs";
        import path from "node:path";
        import * as tsParser from ${JSON.stringify(urls.tsParser)};
        import * as extraFilesParser from ${JSON.stringify(pathToFileURL(require.resolve("typescript-eslint-parser-for-extra-files")).href)};
        import * as parser from ${JSON.stringify(urls.parser)};
        const dir = ${JSON.stringify(dir)};
        const options = { project: path.join(dir, "tsconfig.json"), extraFileExtensions: [".svelte"], disallowAutomaticSingleRunInference: true };
        // typescript-eslint reads the companion first, as in a config that lints .ts files with it.
        tsParser.parseForESLint(fs.readFileSync(path.join(dir, "a.ts"), "utf8"), { ...options, filePath: path.join(dir, "a.ts") });
        const read = (name) => parser.parseForESLint(fs.readFileSync(path.join(dir, name), "utf8"), { ...options, filePath: path.join(dir, name), parser: extraFilesParser });
        read("Foo.svelte");
        const result = read("Bar.svelte");
        const files = result.services.program.getSourceFiles().map((f) => path.basename(f.fileName)).filter((f) => f.startsWith("Foo."));
        console.log(JSON.stringify(files));
      `;
      const byDefault = lastJsonLine<string[]>(
        runChild(script, undefined).stdout,
      );
      assert.ok(
        !byDefault.includes("Foo.svelte.ts"),
        JSON.stringify(byDefault),
      );
      assert.deepStrictEqual(
        byDefault,
        lastJsonLine(runChild(script, "0").stdout),
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("type-aware lint results", () => {
    // A monorepo with two packages and one config block each: `project` in
    // `app`, `projectService` in `lib`, with different `tsconfigRootDir`s.
    // Each package has an importer of a component in `.ts` and in `.svelte`.
    function makeMonorepo(dir: string): void {
      function pkg(name: string): Record<string, string> {
        return {
          [`packages/${name}/tsconfig.json`]: JSON.stringify({
            compilerOptions,
            include: ["./src/**/*"],
          }),
          [`packages/${name}/src/Foo.svelte`]: TS_COMPONENT,
          [`packages/${name}/src/a.ts`]: TS_IMPORTER,
          [`packages/${name}/src/Bar.svelte`]: `<script lang="ts">\n  import Foo from "./Foo.svelte";\n  import type { ComponentProps } from "svelte";\n  export let p: ComponentProps<Foo>;\n  const count: number = p.count;\n</script>\n{count}\n`,
          [`packages/${name}/src/plain.ts`]:
            "export function f(x: unknown): number {\n  const y: number = x as any;\n  return y;\n}\n",
        };
      }

      function block(name: string, typeAware: string): string {
        return `{
        files: ["packages/${name}/**/*.ts", "packages/${name}/**/*.svelte"],
        plugins: { "@typescript-eslint": tseslint.plugin },
        languageOptions: { parser: tseslint.parser, parserOptions: { ${typeAware}, tsconfigRootDir: ${JSON.stringify(path.join(dir, "packages", name))}, extraFileExtensions: [".svelte"], disallowAutomaticSingleRunInference: true } },
        rules: {
          "@typescript-eslint/no-unsafe-assignment": "error",
          "@typescript-eslint/no-unsafe-member-access": "error",
          "@typescript-eslint/no-unnecessary-type-assertion": "error",
        },
      }`;
      }

      writeFiles(dir, {
        ...pkg("app"),
        ...pkg("lib"),
        "eslint.config.mjs": `
          import path from "node:path";
          import tseslint from ${JSON.stringify(urls.tseslint)};
          import * as svelteParser from ${JSON.stringify(urls.parser)};
          export default [
            ${block("app", 'project: "./tsconfig.json"')},
            ${block("lib", "projectService: true")},
            { files: ["**/*.svelte"], languageOptions: { parser: svelteParser, parserOptions: { parser: tseslint.parser } } },
          ];
        `,
      });
    }

    type Report = Record<string, [string | null, number, string][]>;

    /**
     * Lint the monorepo, then edit `app/src/Foo.svelte` on disk and lint
     * again, then lint an unsaved buffer of it and the importers, all with one
     * ESLint instance as an editor does.
     */
    function lintMonorepo(
      flag: Flag,
      concurrency: string,
    ): { stderr: string; reports: Report[] } {
      const dir = makeTempDir("ts-sys-hook-monorepo-");
      try {
        makeMonorepo(dir);
        const { stdout, stderr } = runChild(
          `
          import fs from "node:fs";
          import path from "node:path";
          import { ESLint } from ${JSON.stringify(urls.eslint)};
          const dir = ${JSON.stringify(dir)};
          const concurrency = ${JSON.stringify(concurrency)};
          const eslint = new ESLint({ cwd: dir, ...(concurrency === "off" ? {} : { concurrency: Number(concurrency) }) });
          const toReport = (results) => Object.fromEntries(results.map((r) => [path.relative(dir, r.filePath).split(path.sep).join("/"), r.messages.map((m) => [m.ruleId, m.line, m.message])]).sort(([a], [b]) => a.localeCompare(b)));
          const reports = [toReport(await eslint.lintFiles(["."]))];
          if (concurrency === "off") {
            const foo = path.join(dir, "packages", "app", "src", "Foo.svelte");
            const importers = ["a.ts", "Bar.svelte"].map((f) => path.join(dir, "packages", "app", "src", f));
            fs.writeFileSync(foo, '<script lang="ts">export let count: any;</script>\\n');
            const future = Date.now() / 1000 + 10;
            fs.utimesSync(foo, future, future);
            // The component first, as an editor lints the file it saves.
            const editedFoo = await eslint.lintFiles([foo]);
            reports.push(toReport([...editedFoo, ...(await eslint.lintFiles(importers))]));
            const unsaved = await eslint.lintText('<script lang="ts">export let count: number;</script>\\n', { filePath: foo });
            reports.push(toReport([...unsaved, ...(await eslint.lintFiles(importers))]));
          }
          console.log(JSON.stringify(reports));
          `,
          flag,
        );
        return { stderr, reports: lastJsonLine(stdout) };
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    function unsafe(file: string, report: Report): boolean {
      return report[file].some(
        ([ruleId]) => ruleId === "@typescript-eslint/no-unsafe-assignment",
      );
    }

    it("gives the same results by default and with `=1`, and expected differences with `=0`", () => {
      const byDefault = lintMonorepo(undefined, "off");
      const verbose = lintMonorepo("1", "off");
      const off = lintMonorepo("0", "off");
      assert.strictEqual(byDefault.stderr, "");
      assert.strictEqual(off.stderr, "");
      assert.deepStrictEqual(byDefault.reports, verbose.reports);

      const [initial, edited, unsaved] = byDefault.reports;
      for (const name of ["app", "lib"]) {
        const src = `packages/${name}/src`;
        // The hook resolves `./Foo.svelte` to the component's real types, so
        // `p.count` is a `number`. Without it, the ambient module gives `any`.
        assert.ok(!unsafe(`${src}/a.ts`, initial), JSON.stringify(initial));
        assert.ok(
          !unsafe(`${src}/Bar.svelte`, initial),
          JSON.stringify(initial),
        );
        assert.ok(unsafe(`${src}/a.ts`, off.reports[0]));
        assert.ok(unsafe(`${src}/Bar.svelte`, off.reports[0]));
        // Files that do not import a component are the same in every mode.
        assert.deepStrictEqual(
          initial[`${src}/plain.ts`],
          off.reports[0][`${src}/plain.ts`],
        );
        assert.deepStrictEqual(
          initial[`${src}/Foo.svelte`],
          off.reports[0][`${src}/Foo.svelte`],
        );
      }
      // A saved edit reaches the importers: `count` is now `any`.
      assert.ok(
        unsafe("packages/app/src/a.ts", edited),
        JSON.stringify(edited),
      );
      assert.ok(unsafe("packages/app/src/Bar.svelte", edited));
      // So does an unsaved buffer, as for a linted `.ts` file.
      assert.ok(
        !unsafe("packages/app/src/a.ts", unsaved),
        JSON.stringify(unsaved),
      );
      assert.ok(!unsafe("packages/app/src/Bar.svelte", unsaved));
    });

    it("gives the same results with `--concurrency` by default", () => {
      const byDefault = lintMonorepo(undefined, "2");
      // ESLint may warn that two threads are too many for so few files.
      assert.doesNotMatch(byDefault.stderr, /svelte-eslint-parser/u);
      assert.deepStrictEqual(
        byDefault.reports[0],
        lintMonorepo("1", "off").reports[0],
      );
      // Each worker loads the parser too, but the warning about the value
      // comes from the main thread only.
      const unknown = lintMonorepo("false", "2");
      assert.strictEqual(
        unknown.stderr.match(/svelte-eslint-parser/gu)?.length,
        1,
        unknown.stderr,
      );
    });
  });
});
