import { lt } from "semver";
import type * as Compiler from "./svelte-ast-types-for-v5.js";
import type * as SvAST from "./svelte-ast-types.js";
import type { NormalizedParserOptions } from "./parser-options.js";
import { compilerVersion, svelteVersion } from "./svelte-version.js";
import type { SvelteConfig } from "../svelte-config/index.js";
import { traverseNodes } from "../traverse.js";
import type { ESLintProgram } from "./index.js";
import type { SvelteScriptElement } from "../ast/index.js";
import type * as ESTree from "estree";
import type { Scope } from "eslint";

type ScopeManager = Scope.ScopeManager;

/** The ranges of the scripts of a component. */
export type ScriptRanges = {
  module: [number, number] | null;
  instance: [number, number] | null;
};

function isInRange(
  node: { range?: [number, number] },
  range: [number, number] | null,
): boolean {
  return Boolean(
    range && range[0] <= node.range![0] && node.range![1] <= range[1],
  );
}

/**
 * Gets the names that the reactive declarations of the instance script declare, such as `state` in `$: state = writable(0)`.
 * They are not in the scope yet before `analyzeReactiveScope`.
 */
function getReactiveDeclarationNames(
  topScope: Scope.Scope,
  instanceScriptRange: [number, number] | null,
): Set<string> {
  const names = new Set<string>();
  for (const statement of (topScope.block as ESTree.Program).body) {
    if (
      statement.type !== "LabeledStatement" ||
      statement.label.name !== "$" ||
      statement.body.type !== "ExpressionStatement" ||
      statement.body.expression.type !== "AssignmentExpression" ||
      // Not the statement, which can include the `;` added after the script.
      !isInRange(statement.body.expression.left, instanceScriptRange)
    ) {
      continue;
    }
    const patterns: ESTree.Node[] = [statement.body.expression.left];
    for (let pattern = patterns.pop(); pattern; pattern = patterns.pop()) {
      if (pattern.type === "Identifier") names.add(pattern.name);
      else if (pattern.type === "ObjectPattern")
        patterns.push(
          ...pattern.properties.map((p) =>
            p.type === "Property" ? p.value : p,
          ),
        );
      else if (pattern.type === "ArrayPattern")
        patterns.push(...pattern.elements.filter((e) => e != null));
      else if (pattern.type === "RestElement") patterns.push(pattern.argument);
      else if (pattern.type === "AssignmentPattern")
        patterns.push(pattern.left);
    }
  }
  return names;
}

const runeSymbols: string[] = [
  "$state",
  "$derived",
  "$effect",
  "$props",
  "$bindable",
  "$inspect",
  "$host",
] as const;

/** The context for parsing. */
export type SvelteParseContext = {
  /**
   * Determines if the file is in Runes mode.
   *
   * - Svelte 3/4 does not support Runes mode.
   * - Checks if `runes` configuration exists in:
   *   - `parserOptions`
   *   - `<svelte:options>` in the Svelte file.
   *   - `svelte.config.js`
   * - Returns `true` if the `runes` symbol is present in the Svelte file.
   * - Returns `true` if the Svelte file has a top-level `await` (Svelte 5.36+).
   */
  runes?: boolean;
  /** The version of "svelte/compiler". */
  compilerVersion: string;
  /** The result of static analysis of `svelte.config.js`. */
  svelteConfig: SvelteConfig | null;
};

export function resolveSvelteParseContextForSvelte(
  svelteConfig: SvelteConfig | null,
  parserOptions: NormalizedParserOptions,
  svelteAst: Compiler.Root | SvAST.AstLegacy,
): SvelteParseContext {
  return {
    runes: isRunesAsParseContext(svelteConfig, parserOptions, svelteAst),
    compilerVersion,
    svelteConfig,
  };
}

export function resolveSvelteParseContextForSvelteScript(
  svelteConfig: SvelteConfig | null,
): SvelteParseContext {
  return {
    // .svelte.js files are always in Runes mode for Svelte 5.
    runes: svelteVersion.gte(5),
    compilerVersion,
    svelteConfig,
  };
}

function isRunesAsParseContext(
  svelteConfig: SvelteConfig | null,
  parserOptions: NormalizedParserOptions,
  svelteAst: Compiler.Root | SvAST.AstLegacy,
): boolean | undefined {
  // Svelte 3/4 does not support Runes mode.
  if (!svelteVersion.gte(5)) {
    return false;
  }

  // Parser option.
  if (parserOptions.svelteFeatures?.runes != null) {
    return parserOptions.svelteFeatures?.runes;
  }

  // `<svelte:options>` takes precedence over the compiler option, like the Svelte compiler.
  const svelteOptions = (svelteAst as Compiler.Root).options;
  if (svelteOptions?.runes != null) {
    return svelteOptions?.runes;
  }

  // Compiler option.
  if (svelteConfig?.compilerOptions?.runes != null) {
    return typeof svelteConfig.compilerOptions?.runes === "function"
      ? svelteConfig.compilerOptions.runes({
          filename: parserOptions.filePath ?? "",
        })
      : svelteConfig.compilerOptions?.runes;
  }

  return undefined;
}

/**
 * Checks whether the component references a rune that is not declared anywhere.
 * Svelte turns on runes mode for such a reference.
 * Call this before the rune names are added to the global scope.
 */
export function hasRuneReference(
  scopeManager: ScopeManager,
  scriptRanges: ScriptRanges,
): boolean {
  const storeReferences = getStoreReferencesNamedLikeRunes(
    scopeManager,
    scriptRanges,
  );
  return scopeManager.globalScope!.through.some(
    (reference) =>
      runeSymbols.includes(reference.identifier.name) &&
      !isInType(reference.identifier as ESTree.Identifier) &&
      !storeReferences.has(reference),
  );
}

/**
 * Checks whether the given node is in a TypeScript type, such as `typeof $state` in `let a: typeof $state`.
 * Svelte removes the types before it decides on runes mode.
 */
function isInType(node: ESTree.Node): boolean {
  for (let target: any = node; target; target = target.parent) {
    if (isTypeOnlyNode(target)) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether Svelte treats the given rune name as a store subscription,
 * such as `$state` when the component declares `state`.
 * This follows the synthetic store bindings in `analyze_component` of `svelte/compiler`.
 */
function isStoreSubscription(
  name: string,
  topScope: Scope.Scope,
  scriptRanges: ScriptRanges,
  /** See `getReactiveDeclarationNames()`. */
  reactiveNames: ReadonlySet<string>,
  /** The names being checked, so that `const state = $state.x()` with a `$state` store does not loop. */
  checking = new Set<string>(),
): boolean {
  if (checking.has(name)) return false;
  // Svelte removes the types, so a type does not declare the name.
  // Svelte looks for stores in the scripts, not in the template, such as `{const state = 1}`.
  const def = topScope.set
    .get(name.slice(1))
    ?.defs.find(
      (def) =>
        !isTypeOnlyNode(def.node) &&
        !isTypeOnlyNode(def.parent) &&
        (isInRange(def.name, scriptRanges.module) ||
          isInRange(def.name, scriptRanges.instance)),
    );
  if (!def) {
    // e.g. `$: state = writable(0)`
    return reactiveNames.has(name.slice(1));
  }
  // `import { derived } from 'svelte/store'` does not make `$derived` a store.
  if (
    name === "$derived" &&
    def.type === "ImportBinding" &&
    def.parent.source.value === "svelte/store"
  ) {
    return false;
  }
  return (
    def.type !== "Variable" ||
    // `$state` is still a rune in `let state = $state(0)`.
    !isRuneCall(
      def.node.init,
      // The module script cannot subscribe to a store, so its runes are always runes.
      isInRange(def.name, scriptRanges.module)
        ? () => false
        : (rune) =>
            isStoreSubscription(
              rune,
              topScope,
              scriptRanges,
              reactiveNames,
              new Set([...checking, name]),
            ),
    ) ||
    // A prop such as `let { state } = $props()` can be a store.
    (name !== "$props" && isPropsCall(def.node.init))
  );
}

/** Checks whether the given expression is `$props()`. */
function isPropsCall(node: ESTree.Node | null | undefined): boolean {
  const expression = skipTypes(node);
  return (
    expression?.type === "CallExpression" &&
    skipTypes(expression.callee).name === "$props"
  );
}

/**
 * Gets the references with a rune name that are store subscriptions, such as `$state` when the component declares a `state` store.
 * A reference in the module script is always a rune, because the module script cannot subscribe to a store.
 */
export function getStoreReferencesNamedLikeRunes(
  scopeManager: ScopeManager,
  scriptRanges: ScriptRanges,
  names = getStoreNamesLikeRunes(scopeManager, scriptRanges),
): Set<Scope.Reference> {
  return new Set(
    scopeManager.globalScope!.through.filter(
      ({ identifier }) =>
        names.has(identifier.name) &&
        !isInRange(identifier, scriptRanges.module),
    ),
  );
}

/** Gets the rune names that are store subscriptions outside the module script. */
function getStoreNamesLikeRunes(
  scopeManager: ScopeManager,
  scriptRanges: ScriptRanges,
): Set<string> {
  const topScope =
    scopeManager.scopes.find((scope) => scope.type === "module") ??
    scopeManager.globalScope!;
  const reactiveNames = getReactiveDeclarationNames(
    topScope,
    scriptRanges.instance,
  );
  return new Set(
    runeSymbols.filter((name) =>
      isStoreSubscription(name, topScope, scriptRanges, reactiveNames),
    ),
  );
}

/** A name in a JSDoc type query, such as `$state` in `@param {typeof $state} a`. The scope manager does not have it. */
export type JSDocTypeQuery = { name: string; range: [number, number] };

/**
 * Gets the rune names that are only used as stores,
 * and the store references whose name the module script also uses as a rune.
 */
export function classifyStoresNamedLikeRunes(
  scopeManager: ScopeManager,
  scriptRanges: ScriptRanges,
  jsDocTypeQueries: readonly JSDocTypeQuery[] = [],
): {
  names: Set<string>;
  mixedReferences: Set<Scope.Reference>;
  mixedJSDocTypeQueries: JSDocTypeQuery[];
} {
  const storeNames = getStoreNamesLikeRunes(scopeManager, scriptRanges);
  const storeReferences = getStoreReferencesNamedLikeRunes(
    scopeManager,
    scriptRanges,
    storeNames,
  );
  const storeJSDocTypeQueries = jsDocTypeQueries.filter(
    (query) =>
      storeNames.has(query.name) && !isInRange(query, scriptRanges.module),
  );
  const names = new Set(
    Array.from(storeReferences, (reference) => reference.identifier.name),
  );
  for (const reference of scopeManager.globalScope!.through) {
    // This includes a type such as `typeof $state`.
    if (!storeReferences.has(reference))
      names.delete(reference.identifier.name);
  }
  for (const query of jsDocTypeQueries) {
    if (!storeJSDocTypeQueries.includes(query)) names.delete(query.name);
  }
  return {
    names,
    mixedReferences: new Set(
      [...storeReferences].filter(
        ({ identifier }) => !names.has(identifier.name),
      ),
    ),
    mixedJSDocTypeQueries: storeJSDocTypeQueries.filter(
      (query) => !names.has(query.name),
    ),
  };
}

/**
 * Checks whether the given expression calls a rune, such as `$state(0)`, `$state.raw(0)` and `$inspect(1).with(f)`.
 * This is a simple version of `get_rune` in `svelte/compiler`. It does not check that the rune exists, such as `$state.foo`.
 */
function isRuneCall(
  node: ESTree.Node | null | undefined,
  /** Checks whether a rune name is a store subscription. e.g. `$derived.create()` with a `derived` store */
  isStore: (name: string) => boolean = () => false,
): boolean {
  const expression = skipTypes(node);
  if (expression?.type !== "CallExpression") {
    return false;
  }
  let callee = skipTypes(expression.callee);
  while (callee?.type === "MemberExpression" && !callee.computed) {
    callee = skipTypes(callee.object);
  }
  if (callee?.type === "CallExpression") {
    callee = skipTypes(callee.callee);
  }
  return (
    callee?.type === "Identifier" &&
    runeSymbols.includes(callee.name) &&
    !isStore(callee.name)
  );
}

/** Skips the TypeScript nodes around the expression, because Svelte removes them. */
export function skipTypes(node: any): any {
  let expression = node;
  while (expression && tsNodesWithExpression.has(expression.type)) {
    expression = expression.expression;
  }
  return expression;
}

/**
 * TypeScript nodes that hold a JavaScript expression.
 * Svelte keeps the expression and removes the type.
 */
const tsNodesWithExpression = new Set<string>([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
  "TSParameterProperty",
  "TSExportAssignment",
]);

/**
 * Checks whether Svelte removes the given node with the TypeScript types.
 * This is close to `remove_typescript_nodes` in `svelte/compiler`.
 */
function isTypeOnlyNode(node: any): boolean {
  if (!node) {
    return false;
  }
  if (node.type.startsWith("TS")) {
    return !tsNodesWithExpression.has(node.type);
  }
  return (
    node.declare === true ||
    node.importKind === "type" ||
    node.exportKind === "type"
  );
}

const functionTypes = new Set([
  "ArrowFunctionExpression",
  "FunctionExpression",
  "FunctionDeclaration",
]);

/**
 * Checks whether the component has an `await` that is not inside a function,
 * in the instance script or in the template.
 * Since Svelte 5.36, the compiler turns on runes mode for such an `await`.
 * An `await` in the module script does not count.
 */
export function hasTopLevelAwait(ast: ESLintProgram): boolean {
  if (lt(compilerVersion, "5.36.0")) {
    return false;
  }
  let found = false;
  let skipped: unknown = null;
  let functionDepth = 0;
  traverseNodes(ast, {
    enterNode(node) {
      if (found || skipped) {
        return;
      }
      if (isModuleScript(node)) {
        skipped = node;
        return;
      }
      if (functionTypes.has(node.type)) {
        functionDepth++;
      } else if (
        functionDepth === 0 &&
        (node.type === "AwaitExpression" ||
          (node.type === "ForOfStatement" && node.await))
      ) {
        found = true;
      }
    },
    leaveNode(node) {
      if (skipped) {
        if (skipped === node) {
          skipped = null;
        }
        return;
      }
      if (functionTypes.has(node.type)) {
        functionDepth--;
      }
    },
  });

  return found;
}

/** Checks whether the given node is `<script module>` or `<script context="module">`. */
function isModuleScript(node: { type: string }): boolean {
  if (node.type !== "SvelteScriptElement") {
    return false;
  }
  return (node as SvelteScriptElement).startTag.attributes.some(
    (attr) =>
      attr.type === "SvelteAttribute" &&
      (attr.key.name === "module" ||
        (attr.key.name === "context" &&
          attr.value.length === 1 &&
          attr.value[0].type === "SvelteLiteral" &&
          attr.value[0].value === "module")),
  );
}
