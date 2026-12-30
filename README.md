[![NPM license](https://img.shields.io/npm/l/svelte-eslint-parser.svg)](https://www.npmjs.com/package/svelte-eslint-parser)
[![NPM version](https://img.shields.io/npm/v/svelte-eslint-parser.svg)](https://www.npmjs.com/package/svelte-eslint-parser)
[![NPM downloads](https://img.shields.io/badge/dynamic/json.svg?label=downloads&colorB=green&suffix=/day&query=$.downloads&uri=https://api.npmjs.org//downloads/point/last-day/svelte-eslint-parser&maxAge=3600)](http://www.npmtrends.com/svelte-eslint-parser)
[![NPM downloads](https://img.shields.io/npm/dw/svelte-eslint-parser.svg)](http://www.npmtrends.com/svelte-eslint-parser)
[![NPM downloads](https://img.shields.io/npm/dm/svelte-eslint-parser.svg)](http://www.npmtrends.com/svelte-eslint-parser)
[![NPM downloads](https://img.shields.io/npm/dy/svelte-eslint-parser.svg)](http://www.npmtrends.com/svelte-eslint-parser)
[![NPM downloads](https://img.shields.io/npm/dt/svelte-eslint-parser.svg)](http://www.npmtrends.com/svelte-eslint-parser)
[![Build Status](https://github.com/sveltejs/svelte-eslint-parser/workflows/CI/badge.svg?branch=main)](https://github.com/sveltejs/svelte-eslint-parser/actions?query=workflow%3ACI)
[![Coverage Status](https://coveralls.io/repos/github/sveltejs/svelte-eslint-parser/badge.svg?branch=main)](https://coveralls.io/github/sveltejs/svelte-eslint-parser?branch=main)

<div align="center">

# svelte-eslint-parser

## [Svelte](https://svelte.dev/) parser for [ESLint](https://eslint.org/)

[Live DEMO](https://sveltejs.github.io/svelte-eslint-parser/playground) •
[Discord](https://svelte.dev/chat)

</div>

## Motivation

The `svelte-eslint-parser` aims to make it easy to create your own ESLint rules for [Svelte](https://svelte.dev/).

[eslint-plugin-svelte](https://github.com/sveltejs/eslint-plugin-svelte) is an ESLint plugin built upon this parser, and it already [implements some rules](https://sveltejs.github.io/eslint-plugin-svelte/rules/).

### ESLint Plugins Using svelte-eslint-parser

#### [eslint-plugin-svelte](https://sveltejs.github.io/eslint-plugin-svelte/)

ESLint plugin for Svelte.  
Provides a variety of template-based checks using the Svelte AST.

#### [@intlify/eslint-plugin-svelte](https://github.com/intlify/eslint-plugin-svelte)

ESLint plugin for internationalization (i18n) in Svelte applications, offering helpful i18n-related rules.

---

## Installation

```bash
npm install --save-dev eslint svelte-eslint-parser
```

This parser requires ESLint v10. When you use TypeScript, it also requires `@typescript-eslint/parser` v8.56.0 or later.

---

## Usage

### ESLint Config (`eslint.config.js`)

```js
import js from "@eslint/js";
import svelteParser from "svelte-eslint-parser";

export default [
  js.configs.recommended,
  {
    files: [
      "**/*.svelte",
      "*.svelte",
      // Need to specify the file extension for Svelte 5 with rune symbols
      "**/*.svelte.js",
      "*.svelte.js",
      "**/*.svelte.ts",
      "*.svelte.ts",
    ],
    languageOptions: {
      parser: svelteParser,
    },
  },
];
```

### CLI

```bash
eslint "src/**/*.{js,svelte}"
```

---

## Options

The [parserOptions](https://eslint.org/docs/latest/use/configure/parser#configure-parser-options) for this parser generally match what [espree](https://github.com/eslint/espree#usage)—ESLint's default parser—supports.

For example:

```js
import svelteParser from "svelte-eslint-parser";

export default [
  // ...
  {
    files: [
      // Set .svelte/.js/.ts files. See above for more details.
    ],
    languageOptions: {
      parser: svelteParser,
      parserOptions: {
        sourceType: "module",
        ecmaVersion: 2024,
        ecmaFeatures: {
          globalReturn: false,
          impliedStrict: false,
          jsx: false,
        },
      },
    },
  },
];
```

### parserOptions.parser

Use the `parserOptions.parser` property to define a custom parser for `<script>` tags. Any additional parser options (besides the parser itself) are passed along to the specified parser.

```js
import ts from "typescript-eslint";

export default [
  {
    files: [
      // Set .svelte/.js/.ts files. See above for more details.
    ],
    languageOptions: {
      parser: svelteParser,
      parserOptions: {
        parser: ts.parser,
      },
    },
  },
];
```

#### Using TypeScript in `<script>`

If you use the parser from [typescript-eslint](https://typescript-eslint.io/) (`ts.parser`, a re-export of `@typescript-eslint/parser`) for TypeScript within `<script>` of `.svelte` files, additional configuration is needed. For example:

```js
import ts from "typescript-eslint";

export default [
  // Other config for non-Svelte files
  {
    languageOptions: {
      parser: ts.parser,
      parserOptions: {
        project: "path/to/your/tsconfig.json",
        extraFileExtensions: [".svelte"],
      },
    },
  },
  // Svelte config
  {
    files: [
      // Set .svelte/.js/.ts files. See above for more details.
    ],
    languageOptions: {
      parser: svelteParser,
      // Parse the `<script>` in `.svelte` as TypeScript by adding the following configuration.
      parserOptions: {
        parser: ts.parser,
      },
    },
  },
];
```

#### Using JSDoc types in JavaScript

The configuration above also supports JSDoc type annotations in JavaScript
`<script>` blocks (with no `lang`, `lang="js"`, or `lang="javascript"`) and
`.svelte.js` files. Configure `parserOptions.project` or
`parserOptions.projectService` to enable type-aware lint rules.

```svelte
<script>
  /** @param {number} value */
  function increment(value) {
    return value + 1;
  }
</script>

{increment(1)}
```

When using multiple parsers, assign `ts.parser` to the `js`
entry as well as `ts` to enable JSDoc type information in ordinary `<script>`
blocks. JavaScript configured to use Espree continues to use Espree.

#### Multiple parsers

To switch parsers for each language, provide an object:

```js
import ts from "typescript-eslint";
import espree from "espree";

export default [
  {
    files: [
      // Set .svelte/.js/.ts files. See above for more details.
    ],
    languageOptions: {
      parser: svelteParser,
      parserOptions: {
        parser: {
          ts: ts.parser,
          js: espree,
          typescript: ts.parser,
        },
      },
    },
  },
];
```

### parserOptions.svelteConfig

You can pass your Svelte config to the parser via `parserOptions.svelteConfig`.

In SvelteKit 3 projects, the Svelte config is passed to the `sveltekit()` plugin in `vite.config.js`. Plain Vite projects can also pass it to the `svelte()` plugin. Use [`@sveltejs/load-config`](https://www.npmjs.com/package/@sveltejs/load-config) to load it. It reads both `vite.config.js` and `svelte.config.js`.

```js
import { loadConfig } from "@sveltejs/load-config";

const svelteConfig = (await loadConfig("./", { traverse: false }))?.config;

export default [
  {
    files: [
      // Set .svelte/.js/.ts files. See above for more details.
    ],
    languageOptions: {
      parser: svelteParser,
      parserOptions: {
        svelteConfig,
      },
    },
  },
];
```

If you use `svelte.config.js`, you can also import it directly: `import svelteConfig from "./svelte.config.js";`.

If `parserOptions.svelteConfig` is not set, the parser attempts to statically read some config from `svelte.config.js`. It does not read `vite.config.js`. If you put the Svelte config in `vite.config.js`, pass it via `parserOptions.svelteConfig`.

### parserOptions.svelteFeatures

You can configure how Svelte-specific features are parsed via `parserOptions.svelteFeatures`.

For example:

```js
export default [
  {
    files: [
      // Set .svelte/.js/.ts files. See above for more details.
    ],
    languageOptions: {
      parser: svelteParser,
      parserOptions: {
        svelteFeatures: {
          // This is for Svelte 5. The default is true.
          // If false, ESLint won't recognize rune symbols.
          // If not specified, the parser first uses `<svelte:options runes>` in the file.
          // If that is not set, it reads compilerOptions.runes from the Svelte config.
          // If `parserOptions.svelteConfig` is not given and static analysis fails, it defaults to true.
          runes: true,
        },
      },
    },
  },
];
```

---

## Type-aware lint of `.svelte` files

### `ts.sys.readFile` hook

The parser hooks TypeScript's `ts.sys.readFile` so that TypeScript reads a `.svelte` file as the same virtual TypeScript that the parser lints. The hook is on by default and prints nothing. It speeds up type-aware lint (`project` or `projectService`) of `.svelte` files when `parserOptions.extraFileExtensions` includes `.svelte`. It also changes a type-aware lint of `.ts` files that import `.svelte` files, even when the `.svelte` files are not linted with types: those imports get the component's types, as described below. Only TypeScript programs read files through the hook, so without one it changes nothing.

When `typescript` is installed, the parser loads it at import, even for a lint without types. This adds about 60 to 80 ms and 50 MB of memory to each ESLint process or `--concurrency` worker. Set the variable below to `0` to avoid it.

The `SVELTE_ESLINT_PARSER_EXPERIMENTAL_TS_SYS_HOOK` environment variable controls it:

- Not set: on.
- `0`: off. The parser does not load or patch TypeScript, as in v1.
- `1`: on, and prints warnings when the hook cannot help, for example when `extraFileExtensions` does not include `.svelte`, when neither `project` nor `projectService` is set, or when a real `Foo.svelte.ts` hides `Foo.svelte`. With `--concurrency`, each worker that lints files prints its own warnings.
- Any other value: on, with one warning about the value.

```sh
# Turn the hook off
SVELTE_ESLINT_PARSER_EXPERIMENTAL_TS_SYS_HOOK=0 eslint .
```

The variable is kept for v2 and will be removed in v3, when the hook can no longer be turned off.

When the parser is imported, the hook patches every TypeScript copy that the linter, the current folder, this package or typescript-eslint loads, so typescript-eslint never creates a program without it. A copy loaded later is patched when the first `.svelte` file is parsed. Several copies of this package in one process share one hook.

The hook also resolves `.svelte` import specifiers to the
imported component's virtual module, so type-aware rules see a component's
real prop, event, and slot types across files. `import Foo from "./Foo.svelte"`
is resolved through a virtual `Foo.svelte.ts` companion that the hook serves
from the same translation — no `tsconfig` changes are required. If a real
`Foo.svelte.ts` (a Svelte runes module) exists on disk, it always takes
precedence and the hook leaves it untouched. In that case component prop types
are not available for that component, because plain TypeScript resolution picks
the module instead of the component. To avoid this name collision, enable the
`svelte/no-conflicting-module-names` rule from `eslint-plugin-svelte` (v3.22.0
or later), which reports a `Foo.svelte` and `Foo.svelte.ts` pair. A real
`Foo.svelte.d.ts`, which `svelte-package` writes next to each component of a
library, also takes precedence, so a library component keeps the types its
package declares.

In an ES module package with `moduleResolution` set to `Node16` or `NodeNext`, TypeScript does not look for `Foo.svelte.ts` for a relative `./Foo.svelte` import, so the import keeps the ambient `.svelte` module type. Use `Bundler` resolution to get the component's types there.

With `typescript-eslint-parser-for-extra-files` as the script parser and `parserOptions.project` set, the hook leaves `.svelte` imports to that parser, which translates them with svelte2tsx. With `projectService` alone, that parser calls `@typescript-eslint/parser`, and the hook still serves the `X.svelte.ts` companion.

Component typing currently requires a TypeScript `<script>` and supports
Svelte 3, 4, and 5. Props come from `$props()` annotations or destructuring
in runes mode, and from `$$Props` or exported `let` bindings in legacy mode.
Defaulted props are optional. Explicit `$$Events` and `$$Slots` declarations
supply event and slot types; otherwise those types remain permissive.
Instance exports (`export const`, `export function`, `export class`, and
`export { … }` in the instance script) are part of the component instance type,
so a `bind:this` target typed as the component sees them.
With Svelte 5, a `generics` component's type arguments are inferred from the
non-function attributes, bindings, and spreads passed to it, so its snippet
parameters, callback attributes, and function binding setters receive the
inferred types. Such a component is also a generic type, so `Foo<Row>` is a
valid instance type whose props use `Row`; a bare `Foo` uses the constraints.

This is not a full replacement for Svelte's generated component declarations.
Unannotated props without defaults use `any`, and rest props keep the prop type
open. Outside of that inference and the props of `Foo<Row>` (for example
`ComponentProps<typeof Foo>`, instance exports, `$$Events`, `$$Slots`, or
Svelte 3/4), generic parameters are represented by their constraints rather
than preserving a generic component signature. Slot types inferred from template
markup are not synthesized. JavaScript-only components do not receive this
TypeScript translation.

Caveat: rules that read raw TypeScript diagnostics
(`program.getSemanticDiagnostics()` and friends) report positions inside
the parser's virtual shim — a pre-existing property of type-aware Svelte
lint, not specific to the hook.

---

## Editor Integrations

### Visual Studio Code

Use the [dbaeumer.vscode-eslint](https://marketplace.visualstudio.com/items?itemName=dbaeumer.vscode-eslint) extension provided by Microsoft.

By default, it only targets `*.js` and `*.jsx`, so you need to configure `.svelte` file support. For example, in **.vscode/settings.json**:

```json
{
  "eslint.validate": ["javascript", "javascriptreact", "svelte"]
}
```

---

## Usage for Custom Rules / Plugins

- See [AST.md](./docs/AST.md) for the AST specification. You can explore it on the [Live DEMO](https://sveltejs.github.io/svelte-eslint-parser/).
- This parser generates its own [ScopeManager](https://eslint.org/docs/developer-guide/scope-manager-interface). Check the [Live DEMO](https://sveltejs.github.io/svelte-eslint-parser/scope).
- Several rules are [already implemented] in [`eslint-plugin-svelte`], and their source code can be a helpful reference.

---

## Contributing

Contributions are welcome! Please open an issue or submit a PR on GitHub.  
For internal details, see [internal-mechanism.md](./docs/internal-mechanism.md).

We want a merged PR here to stay a fair signal of the author's experience for anyone who looks at it later. Using AI or other tools is fine. What we want to avoid is PRs opened mainly to add a contribution to a profile. So for some PRs from first-time contributors, a bot asks the author why they want to work on it and how they checked the fix. For example, it asks when the PR was opened soon after the issue was filed, or when the author opened PRs to many other repositories in a short time. A short reply is enough. If there is no reply within 24 hours, the PR is closed, and a maintainer may fix the issue in a separate PR. If you want to fix an issue that was filed less than 1 hour ago, please comment on the issue first.

---

## License

See [LICENSE](LICENSE) (MIT) for rights and limitations.
