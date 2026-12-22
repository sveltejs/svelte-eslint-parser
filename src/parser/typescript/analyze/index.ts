import type { TSESTree } from "@typescript-eslint/types";
import type * as eslint from "eslint";
import {
  addAllReferences,
  addVariable,
  getAllReferences,
  getProgramScope,
  getScopeFromNode,
  removeAllScopeAndVariableAndReference,
  removeIdentifierReference,
  removeIdentifierVariable,
  replaceScope,
} from "../../../scope/index.js";
import {
  addElementsToSortedArray,
  sortedLastIndex,
} from "../../../utils/index.js";
import { parseScriptWithoutAnalyzeScope } from "../../script.js";
import { removeInsertedSemicolons } from "../../script-separators.js";
import { VirtualTypeScriptContext } from "../context.js";
import type { TSESParseForESLintResult } from "../types.js";
import type ESTree from "estree";
import type { SvelteAttribute, SvelteHTMLElement } from "../../../ast/index.js";
import type { NormalizedParserOptions } from "../../parser-options.js";
import { setParent } from "../set-parent.js";
import { getGlobalsForSvelte, globalsForRunes } from "../../globals.js";
import {
  classifyStoresNamedLikeRunes,
  type JSDocTypeQuery,
  skipTypes,
  type SvelteParseContext,
} from "../../svelte-parse-context.js";
import { getKeys, getNodes } from "../../../traverse.js";
import { withoutProjectParserOptions } from "../../parser-options.js";
import {
  appendComponentDefaultExport,
  getInstanceStatements,
  type InstanceGenerics,
} from "./component.js";

const RE_LEADING_WHITESPACE = /^\s*/u;
const RE_JSDOC_TYPE_TAG = /(?:^|[\s*])@type\s*\{/u;
/** A rune name in a type query, such as `typeof $state`. */
const RE_JSDOC_TYPE_QUERY =
  /\btypeof\s+(\$(?:state|derived|effect|props|bindable|inspect|host))(?![\w$])/gu;
/** The parentheses between a JSDoc cast and its expression. */
const RE_OPEN_PARENTHESES = /^\s*\([\s(]*$/u;
/** A JSDoc tag that gives a type to the declaration's value. e.g. `@type {T}` and `@satisfies {T}` */
const RE_JSDOC_CONTEXTUAL_TYPE_TAG = /(?:^|[\s*])@(?:type|satisfies)\s*\{/u;

export type AnalyzeTypeScriptContext = {
  slots: Set<SvelteHTMLElement>;
  svelteParseContext: SvelteParseContext;
  /** Source range of the instance `<script>` content; the virtual code concatenates both scripts. */
  instanceScriptRange?: [number, number] | null;
  /** Source range of the module `<script>` content. */
  moduleScriptRange?: [number, number] | null;
  /** `generics` attribute of the instance `<script>`. */
  instanceGenerics?: InstanceGenerics | null;
  /** Indexes of the semicolons put between the scripts in the virtual code. */
  insertedSemicolonIndexes?: readonly number[];
};

type TransformInfo = {
  node: TSESTree.Node;
  /** `nested` has the transforms inside the range of `node`. They are skipped unless this applies them. */
  transform: (ctx: VirtualTypeScriptContext, nested: TransformInfo[]) => void;
};

type SvelteTypeScriptCode = {
  /**
   * User-authored <script> content.
   *
   * Example:
   *   <script lang="ts">
   *     const x = $derived(0);
   *   </script>
   */
  script: string;

  /**
   * Template code that is wrapped in the synthetic render function, where
   * template scopes are modeled.
   *
   * Example:
   *   {#if ok}
   *     {const x = $derived(0)}
   *   {/if}
   */
  render: string;

  /**
   * Template-generated code that must stay outside the render wrapper, such as
   * top-level snippets.
   *
   * Example:
   *   {#snippet s()}
   *     {const x = $derived(0)}
   *   {/snippet}
   */
  rootScope: string;
};

/**
 * Analyze TypeScript source code in Svelte.
 * Generate virtual code to provide correct type information for Svelte store reference names, scopes, and runes.
 * See https://github.com/sveltejs/svelte-eslint-parser/blob/main/docs/internal-mechanism.md#scope-types
 */
export function analyzeTypeScriptInSvelte(
  /** Split virtual code generated from the Svelte component. */
  code: SvelteTypeScriptCode,
  attrs: Record<string, string | undefined>,
  parserOptions: NormalizedParserOptions,
  context: AnalyzeTypeScriptContext,
): VirtualTypeScriptContext {
  const ctx = new VirtualTypeScriptContext(
    code.script + code.render + code.rootScope,
  );
  ctx.appendOriginal(RE_LEADING_WHITESPACE.exec(code.script)![0].length);

  const parsed = parseScriptWithoutAnalyzeScope(
    code.script + code.render + code.rootScope,
    attrs,
    withoutProjectParserOptions(parserOptions),
  );
  // So that the statements of each script are found by their ranges.
  removeInsertedSemicolons(parsed, context.insertedSemicolonIndexes ?? []);
  const result = parsed as unknown as TSESParseForESLintResult;

  ctx._beforeResult = result;

  setParent(result);
  const isJavaScript =
    !attrs.lang || attrs.lang === "js" || attrs.lang === "javascript";
  const {
    names: storeNames,
    mixedReferences: mixedStoreReferences,
    mixedJSDocTypeQueries,
  } = classifyStoresNamedLikeRunes(
    result.scopeManager as eslint.Scope.ScopeManager,
    {
      module: context.moduleScriptRange ?? null,
      instance: context.instanceScriptRange ?? null,
    },
    // TypeScript does not use JSDoc types in TypeScript code.
    isJavaScript ? getJSDocTypeQueries(result) : [],
  );
  const derivedHelperId = ctx.generateUniqueId("$derivedArgument");
  analyzeStoreReferenceNames(
    result,
    context.svelteParseContext,
    storeNames,
    mixedStoreReferences,
    mixedJSDocTypeQueries,
    ctx,
  );

  analyzeDollarDollarVariables(
    result,
    ctx,
    context.svelteParseContext,
    context.slots,
  );

  analyzeRuneVariables(
    result,
    ctx,
    context.svelteParseContext,
    storeNames,
    derivedHelperId,
  );

  const legacyPropsTransformers = analyzeLegacyProps(
    result,
    context.instanceScriptRange ?? null,
    context.svelteParseContext,
    ctx,
  );

  if (isJavaScript) {
    // Keep leading JSDoc attached to the user's declaration, not to the last
    // synthetic declaration inserted above it.
    ctx.appendVirtualScript("\n");
  }

  const scriptTransformers: TransformInfo[] = [
    ...analyzeReactiveScopes(result),
    ...legacyPropsTransformers,
  ];
  const renderTransformers: TransformInfo[] = [];
  const rootScopeTransformers: TransformInfo[] = [];
  const renderStart = code.script.length;
  const rootScopeStart = code.script.length + code.render.length;
  for (const transform of analyzeDollarDerivedScopes(
    result,
    context.svelteParseContext,
    storeNames,
    mixedStoreReferences,
    derivedHelperId,
    // TypeScript does not use JSDoc types in TypeScript code.
    isJavaScript ? code.script + code.render + code.rootScope : null,
  )) {
    // Only `$derived(...)` in `<script>` is transformed. A declaration tag in
    // the template only lives while its enclosing blocks are rendered, so its
    // argument keeps the narrowing of the enclosing `{#if}`, `{:else}`, etc.,
    // as with svelte2tsx:
    //   {#if action?.name === "change"}
    //     {const value = $derived(action.id)}
    //   {/if}
    if (transform.node.range[0] < renderStart) {
      scriptTransformers.push(transform);
    }
  }
  for (const transform of analyzeBindableProps(
    result,
    // TypeScript does not use JSDoc types in TypeScript code.
    isJavaScript ? code.script + code.render + code.rootScope : null,
    context.svelteParseContext,
  )) {
    if (transform.node.range[0] < renderStart) {
      scriptTransformers.push(transform);
    } else if (transform.node.range[0] < rootScopeStart) {
      renderTransformers.push(transform);
    } else {
      rootScopeTransformers.push(transform);
    }
  }

  applyTransforms(scriptTransformers, ctx);

  analyzeRenderScopes(code, ctx, () =>
    applyTransforms(renderTransformers, ctx),
  );

  // Type checking non-module TypeScript code can report
  // `Cannot redeclare block-scoped variable 'xxx'`, so add a dummy export.
  // Keep it before consuming `rootScope` so it remains a standalone statement
  // at the render/rootScope boundary instead of splitting transformed rootScope
  // expressions such as `{#snippet s()}{const x = $derived(0)}{/snippet}`.
  // See https://github.com/sveltejs/svelte-eslint-parser/issues/557
  if (!hasExportDeclaration(result.ast)) {
    appendDummyExport(ctx);
  }

  // This starts consuming `rootScope`. Keep it after `analyzeRenderScopes()` so
  // top-level snippet code is emitted outside the synthetic render function:
  //   {#snippet s()}
  //     {const x = $derived(0)}
  //   {/snippet}
  // Keep it after the dummy export above so the export can stay at the
  // render/rootScope boundary.
  applyTransforms(rootScopeTransformers, ctx);

  ctx.appendOriginalToEnd();

  // Emitted last so it lands as a standalone top-level statement.
  appendComponentDefaultExport(
    result,
    (start, end) => ctx.getRenamedText(start, end),
    ctx,
    context.svelteParseContext,
    context.instanceScriptRange ?? null,
    context.instanceGenerics ?? null,
  );

  return ctx;
}
/**
 * Analyze TypeScript source code.
 * Generate virtual code to provide correct type information for Svelte runes.
 * See https://github.com/sveltejs/svelte-eslint-parser/blob/main/docs/internal-mechanism.md#scope-types
 */
export function analyzeTypeScript(
  code: string,
  attrs: Record<string, string | undefined>,
  parserOptions: NormalizedParserOptions,
  svelteParseContext: SvelteParseContext,
): VirtualTypeScriptContext {
  const ctx = new VirtualTypeScriptContext(code);
  ctx.appendOriginal(RE_LEADING_WHITESPACE.exec(code)![0].length);

  const result = parseScriptWithoutAnalyzeScope(
    code,
    attrs,
    withoutProjectParserOptions(parserOptions),
  ) as unknown as TSESParseForESLintResult;

  ctx._beforeResult = result;

  // A `.svelte.js` or `.svelte.ts` module does not have store subscriptions.
  const storeNames = new Set<string>();
  const derivedHelperId = ctx.generateUniqueId("$derivedArgument");
  analyzeRuneVariables(
    result,
    ctx,
    svelteParseContext,
    storeNames,
    derivedHelperId,
  );

  const isJavaScript =
    !attrs.lang || attrs.lang === "js" || attrs.lang === "javascript";
  if (isJavaScript) {
    ctx.appendVirtualScript("\n");
  }

  applyTransforms(
    [
      ...analyzeDollarDerivedScopes(
        result,
        svelteParseContext,
        storeNames,
        new Set(),
        derivedHelperId,
        isJavaScript ? code : null,
      ),
    ],
    ctx,
  );

  ctx.appendOriginalToEnd();

  return ctx;
}

function hasExportDeclaration(ast: TSESParseForESLintResult["ast"]): boolean {
  for (const node of ast.body) {
    if (
      node.type === "ExportNamedDeclaration" ||
      node.type === "ExportDefaultDeclaration"
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Analyze the store reference names.
 * Insert type definitions code to provide correct type information for variables that begin with `$`.
 */
function analyzeStoreReferenceNames(
  result: TSESParseForESLintResult,
  svelteParseContext: SvelteParseContext,
  storeNames: ReadonlySet<string>,
  /** The store references whose name is also used as a rune. */
  mixedStoreReferences: ReadonlySet<eslint.Scope.Reference>,
  /** The same in JSDoc, such as `$state` in `@param {typeof $state} a`. */
  mixedJSDocTypeQueries: readonly JSDocTypeQuery[],
  ctx: VirtualTypeScriptContext,
) {
  const globals = getGlobalsForSvelte(svelteParseContext);
  const scopeManager = result.scopeManager;
  const programScope = getProgramScope(
    scopeManager as eslint.Scope.ScopeManager,
  );
  /** The names in the virtual code and the names of the stores. */
  const maybeStoreRefNames = new Map<string, string>();

  for (const reference of scopeManager.globalScope!.through) {
    if (
      // Begin with `$`.
      reference.identifier.name.startsWith("$") &&
      // Ignore globals
      (!globals.includes(reference.identifier.name as never) ||
        storeNames.has(reference.identifier.name)) &&
      // Ignore if it is already defined.
      !programScope.set.has(reference.identifier.name)
    ) {
      maybeStoreRefNames.set(
        reference.identifier.name,
        reference.identifier.name.slice(1),
      );
    }
  }
  // One name cannot have the types of both the rune and the store, so use another name for the store.
  const mixedIdentifiers = [
    ...Array.from(mixedStoreReferences, ({ identifier }) => ({
      name: identifier.name,
      range: identifier.range!,
      shorthand: isShorthandValue(identifier as TSESTree.Identifier),
    })),
    ...mixedJSDocTypeQueries.map((query) => ({ ...query, shorthand: false })),
  ].sort((a, b) => a.range[0] - b.range[0]);
  for (const name of new Set(mixedIdentifiers.map(({ name }) => name))) {
    const newName = `${name}${ctx.generateUniqueId("store")}`;
    ctx.renameIdentifiers(
      mixedIdentifiers
        .filter((identifier) => identifier.name === name)
        .map(({ range, shorthand }) => ({ range, shorthand })),
      name,
      newName,
    );
    maybeStoreRefNames.set(newName, name.slice(1));
  }

  if (maybeStoreRefNames.size) {
    const storeValueTypeName = ctx.generateUniqueId("StoreValueType");
    ctx.appendVirtualScript(
      `type ${storeValueTypeName}<T> = T extends null | undefined
? T
: T extends object & { subscribe(run: infer F, ...args: any): any }
? F extends (value: infer V, ...args: any) => any
? V
: never
: T;`,
    );
    ctx.restoreContext.addRestoreStatementProcess((node, result) => {
      if (
        node.type !== "TSTypeAliasDeclaration" ||
        node.id.name !== storeValueTypeName
      ) {
        return false;
      }
      const program = result.ast;
      program.body.splice(program.body.indexOf(node), 1);

      const scopeManager = result.scopeManager as eslint.Scope.ScopeManager;
      // Remove `type` scope
      removeAllScopeAndVariableAndReference(node, {
        visitorKeys: result.visitorKeys,
        scopeManager,
      });
      return true;
    });

    for (const [nm, realName] of maybeStoreRefNames) {
      ctx.appendVirtualScript(
        `declare let ${nm}: ${storeValueTypeName}<typeof ${realName}>;`,
      );
      ctx.restoreContext.addRestoreStatementProcess((node, result) => {
        if (
          node.type !== "VariableDeclaration" ||
          !node.declare ||
          node.declarations.length !== 1 ||
          node.declarations[0].id.type !== "Identifier" ||
          node.declarations[0].id.name !== nm
        ) {
          return false;
        }
        const program = result.ast;
        program.body.splice(program.body.indexOf(node), 1);

        const scopeManager = result.scopeManager as eslint.Scope.ScopeManager;

        // Remove `declare` variable
        removeAllScopeAndVariableAndReference(node, {
          visitorKeys: result.visitorKeys,
          scopeManager,
        });

        return true;
      });
    }
  }
}

/** Gets the names in JSDoc type queries that look like runes, such as `$state` in `@param {typeof $state} a`. */
function getJSDocTypeQueries(
  result: TSESParseForESLintResult,
): JSDocTypeQuery[] {
  const queries: JSDocTypeQuery[] = [];
  for (const comment of result.ast.comments ?? []) {
    if (comment.type !== "Block" || !comment.value.startsWith("*")) continue;
    // The value starts after `/*`.
    const start = comment.range[0] + 2;
    for (const match of comment.value.matchAll(RE_JSDOC_TYPE_QUERY)) {
      const name = match[1];
      const index = start + match.index + match[0].length - name.length;
      queries.push({ name, range: [index, index + name.length] });
    }
  }
  return queries;
}

/** Checks whether the identifier is the value of a shorthand property. e.g. `{ a }` and `{ a = 1 }` */
function isShorthandValue(identifier: TSESTree.Identifier): boolean {
  const value =
    identifier.parent.type === "AssignmentPattern" &&
    identifier.parent.left === identifier
      ? identifier.parent
      : identifier;
  return value.parent.type === "Property" && value.parent.shorthand;
}

/**
 * Analyze `$$slots`, `$$props`, and `$$restProps` .
 * Insert type definitions code to provide correct type information for `$$slots`, `$$props`, and `$$restProps`.
 */
function analyzeDollarDollarVariables(
  result: TSESParseForESLintResult,
  ctx: VirtualTypeScriptContext,
  svelteParseContext: SvelteParseContext,
  slots: Set<SvelteHTMLElement>,
) {
  const globals = getGlobalsForSvelte(svelteParseContext);
  const scopeManager = result.scopeManager;
  for (const globalName of globals) {
    if (
      !scopeManager.globalScope!.through.some(
        (reference) => reference.identifier.name === globalName,
      )
    ) {
      continue;
    }
    switch (globalName) {
      case "$$props":
        appendDeclareVirtualScript(globalName, `{ [index: string]: any }`);
        break;
      case "$$restProps":
        appendDeclareVirtualScript(globalName, `{ [index: string]: any }`);
        break;
      case "$$slots": {
        const nameTypes = new Set<string>();
        for (const slot of slots) {
          const nameAttr = slot.startTag.attributes.find(
            (attr): attr is SvelteAttribute =>
              attr.type === "SvelteAttribute" && attr.key.name === "name",
          );
          if (!nameAttr || nameAttr.value.length === 0) {
            nameTypes.add('"default"');
            continue;
          }

          if (nameAttr.value.length === 1) {
            const value = nameAttr.value[0];
            if (value.type === "SvelteLiteral") {
              nameTypes.add(JSON.stringify(value.value));
            } else {
              nameTypes.add("string");
            }
            continue;
          }
          nameTypes.add(
            `\`${nameAttr.value
              .map((value) =>
                value.type === "SvelteLiteral"
                  ? value.value.replace(/([$`])/gu, "\\$1")
                  : "${string}",
              )
              .join("")}\``,
          );
        }

        appendDeclareVirtualScript(
          globalName,
          `Record<${
            nameTypes.size > 0 ? [...nameTypes].join(" | ") : "any"
          }, boolean>`,
        );
        break;
      }
      case "$state":
      case "$derived":
      case "$effect":
      case "$props":
      case "$bindable":
      case "$inspect":
      case "$host":
        // Processed by `analyzeRuneVariables`.
        break;
      default: {
        const _: never = globalName;
        throw Error(`Unknown global: ${_}`);
      }
    }
  }

  /** Append declare virtual script */
  function appendDeclareVirtualScript(name: string, type: string) {
    ctx.appendVirtualScript(`declare let ${name}: ${type};`);
    ctx.restoreContext.addRestoreStatementProcess((node, result) => {
      if (
        node.type !== "VariableDeclaration" ||
        !node.declare ||
        node.declarations.length !== 1 ||
        node.declarations[0].id.type !== "Identifier" ||
        node.declarations[0].id.name !== name
      ) {
        return false;
      }
      const program = result.ast;
      program.body.splice(program.body.indexOf(node), 1);

      const scopeManager = result.scopeManager as eslint.Scope.ScopeManager;

      // Remove `declare` variable
      removeAllScopeAndVariableAndReference(node, {
        visitorKeys: result.visitorKeys,
        scopeManager,
      });

      return true;
    });
  }
}

/** Append dummy export */
function appendDummyExport(ctx: VirtualTypeScriptContext) {
  ctx.appendVirtualScript(`export namespace SvelteEslintParserModuleMarker {}`);
  ctx.restoreContext.addRestoreStatementProcess((node, result) => {
    if (
      node.type !== "ExportNamedDeclaration" ||
      node.declaration?.type !== "TSModuleDeclaration" ||
      node.declaration.kind !== "namespace" ||
      node.declaration.id.type !== "Identifier" ||
      node.declaration.id.name !== "SvelteEslintParserModuleMarker"
    ) {
      return false;
    }
    const program = result.ast;
    program.body.splice(program.body.indexOf(node), 1);

    const scopeManager = result.scopeManager as eslint.Scope.ScopeManager;

    // Remove `declare` variable
    removeAllScopeAndVariableAndReference(node, {
      visitorKeys: result.visitorKeys,
      scopeManager,
    });

    return true;
  });
}

/**
 * Analyze Runes.
 * Insert type definitions code to provide correct type information for Runes.
 */
function analyzeRuneVariables(
  result: TSESParseForESLintResult,
  ctx: VirtualTypeScriptContext,
  svelteParseContext: SvelteParseContext,
  /** The rune names that are store subscriptions. */
  storeNames: ReadonlySet<string>,
  /** The name of the function that wraps the argument of `$derived(...)`. */
  derivedHelperId: string,
) {
  // No processing is needed if the user is determined not to be in Runes mode.
  if (svelteParseContext.runes === false) {
    return;
  }
  const scopeManager = result.scopeManager;
  for (const globalName of globalsForRunes) {
    if (
      !scopeManager.globalScope!.through.some(
        (reference) => reference.identifier.name === globalName,
      ) ||
      storeNames.has(globalName)
    ) {
      continue;
    }
    switch (globalName) {
      // See https://github.com/sveltejs/svelte/blob/bd2d3db6d0d7a931c2e84c38a5c537e30dda1dbe/packages/svelte/types/index.d.ts#L3124
      case "$state": {
        appendDeclareFunctionVirtualScripts(globalName, [
          "<T>(initial: T): T",
          "<T>(): T | undefined",
        ]);
        appendDeclareNamespaceVirtualScripts(globalName, [
          "export function deep<T>(initial: T): T;",
          "export function deep<T>(): T | undefined;",
        ]);
        appendDeclareNamespaceVirtualScripts(globalName, [
          "export function eager<T>(value: T): T",
        ]);
        appendDeclareNamespaceVirtualScripts(globalName, [
          "export function raw<T>(initial: T): T;",
          "export function raw<T>(): T | undefined;",
        ]);
        appendDeclareNamespaceVirtualScripts(globalName, [
          "export function snapshot<T>(state: T): T;",
        ]);

        break;
      }
      // See https://github.com/sveltejs/svelte/blob/3fa3dd78a1cbaa88a1571977b76bf6f02ed4231d/packages/svelte/types/index.d.ts#L3247
      case "$derived": {
        appendDeclareFunctionVirtualScripts(globalName, [
          "<T>(expression: T): T",
        ]);
        appendDeclareNamespaceVirtualScripts(globalName, [
          "export function by<T>(fn: () => T): T;",
          "export function deep<T>(expression: T): T;",
        ]);
        // Used by `transformForDollarDerived()`.
        appendDeclareFunctionVirtualScripts(derivedHelperId, [
          "<T>(fn: () => T): T",
        ]);
        break;
      }
      // See https://github.com/sveltejs/svelte/blob/3fa3dd78a1cbaa88a1571977b76bf6f02ed4231d/packages/svelte/types/index.d.ts#L3307
      case "$effect": {
        appendDeclareFunctionVirtualScripts(globalName, [
          "(fn: () => void | (() => void)): void",
        ]);
        appendDeclareNamespaceVirtualScripts(globalName, [
          "export function pre(fn: () => void | (() => void)): void;",
          "export function pending(): number;",
          "export function tracking(): boolean;",
          "export function root(fn: () => void | (() => void)): () => void;",
        ]);
        break;
      }
      // See https://github.com/sveltejs/svelte/blob/3fa3dd78a1cbaa88a1571977b76bf6f02ed4231d/packages/svelte/types/index.d.ts#L3416
      case "$props": {
        // NOTE: In the Svelte repository's `index.d.ts`, the return type is any, but that triggers `@typescript-eslint/no-unsafe-assignment`. To avoid this, use generics here.
        appendDeclareFunctionVirtualScripts(globalName, [
          "<T>(): T",
          // Used for `$props()` with `$bindable()` props. See `transformForBindableProps()`.
          // `T[P] | ...` keeps `undefined` in the types of other props. With `P extends K ? T[P] | undefined : T[P]`, TS drops it when inferring `T`.
          // The keys are strings. This also works for number keys such as `1: number` when `T` is inferred.
          "<T, K extends string>(...bindableKeys: K[]): { [P in keyof T]: T[P] | (P extends K ? undefined : never) }",
        ]);
        appendDeclareNamespaceVirtualScripts(globalName, [
          "export function id(): string;",
        ]);
        break;
      }
      // See https://github.com/sveltejs/svelte/blob/3fa3dd78a1cbaa88a1571977b76bf6f02ed4231d/packages/svelte/types/index.d.ts#L3459
      case "$bindable": {
        appendDeclareFunctionVirtualScripts(globalName, [
          "<T>(fallback?: T): T",
        ]);
        break;
      }
      // See https://github.com/sveltejs/svelte/blob/3fa3dd78a1cbaa88a1571977b76bf6f02ed4231d/packages/svelte/types/index.d.ts#L3502
      case "$inspect": {
        appendDeclareFunctionVirtualScripts(globalName, [
          `<T extends any[]>(...values: T): { with: (fn: (type: 'init' | 'update', ...values: T) => void) => void }`,
        ]);
        appendDeclareNamespaceVirtualScripts(globalName, [
          "export function trace(name?: string): void;",
        ]);
        break;
      }
      // See https://github.com/sveltejs/svelte/blob/3fa3dd78a1cbaa88a1571977b76bf6f02ed4231d/packages/svelte/types/index.d.ts#L3565
      case "$host": {
        appendDeclareFunctionVirtualScripts(globalName, [
          `<El extends HTMLElement = HTMLElement>(): El`,
        ]);
        break;
      }
      default: {
        const _: never = globalName;
        throw Error(`Unknown global: ${_}`);
      }
    }
  }

  /** Append declare virtual script */
  function appendDeclareFunctionVirtualScripts(name: string, types: string[]) {
    for (const type of types) {
      ctx.appendVirtualScript(`declare function ${name}${type};`);
      ctx.restoreContext.addRestoreStatementProcess((node, result) => {
        if (
          node.type !== "TSDeclareFunction" ||
          !node.declare ||
          node.id?.type !== "Identifier" ||
          node.id.name !== name
        ) {
          return false;
        }
        const program = result.ast;
        program.body.splice(program.body.indexOf(node), 1);

        const scopeManager = result.scopeManager as eslint.Scope.ScopeManager;

        // Remove `declare` variable
        removeAllScopeAndVariableAndReference(node, {
          visitorKeys: result.visitorKeys,
          scopeManager,
        });

        return true;
      });
    }
  }

  function appendDeclareNamespaceVirtualScripts(
    name: string,
    scripts: string[],
  ) {
    for (const script of scripts) {
      ctx.appendVirtualScript(`declare namespace ${name} { ${script} }`);
      ctx.restoreContext.addRestoreStatementProcess((node, result) => {
        if (
          node.type !== "TSModuleDeclaration" ||
          !node.declare ||
          node.id?.type !== "Identifier" ||
          node.id.name !== name
        ) {
          return false;
        }
        const program = result.ast;
        program.body.splice(program.body.indexOf(node), 1);

        const scopeManager = result.scopeManager as eslint.Scope.ScopeManager;

        // Remove `declare` variable
        removeAllScopeAndVariableAndReference(node, {
          visitorKeys: result.visitorKeys,
          scopeManager,
        });

        return true;
      });
    }
  }
}

/**
 * Analyze the reactive scopes.
 * Transform source code to provide the correct type information in the `$:` statements.
 */
function* analyzeReactiveScopes(
  result: TSESParseForESLintResult,
): Iterable<TransformInfo> {
  const scopeManager = result.scopeManager;
  const throughIds = scopeManager.globalScope!.through.map(
    (reference) => reference.identifier,
  );
  for (const statement of result.ast.body) {
    if (statement.type === "LabeledStatement" && statement.label.name === "$") {
      if (
        statement.body.type === "ExpressionStatement" &&
        statement.body.expression.type === "AssignmentExpression" &&
        statement.body.expression.operator === "=" &&
        // Must be a pattern that can be used in the LHS of variable declarations.
        // https://github.com/sveltejs/svelte-eslint-parser/issues/213
        (statement.body.expression.left.type === "Identifier" ||
          statement.body.expression.left.type === "ArrayPattern" ||
          statement.body.expression.left.type === "ObjectPattern")
      ) {
        const left = statement.body.expression.left;
        if (
          throughIds.some(
            (id) =>
              left.range[0] <= id.range[0] && id.range[1] <= left.range[1],
          )
        ) {
          const node = statement;
          const expression = statement.body.expression;
          yield {
            node,
            transform: (ctx) =>
              transformForDeclareReactiveVar(
                node,
                left,
                expression,
                result.ast.tokens,
                ctx,
              ),
          };
          continue;
        }
      }
      yield {
        node: statement,
        transform: (ctx) => transformForReactiveStatement(statement, ctx),
      };
    }
  }
}

/**
 * Analyze the $derived scopes.
 * Transform source code to provide the correct type information in the `$derived(...)` and `$derived.deep(...)` expressions.
 */
function* analyzeDollarDerivedScopes(
  result: TSESParseForESLintResult,
  svelteParseContext: SvelteParseContext,
  /** The rune names that are store subscriptions. */
  storeNames: ReadonlySet<string>,
  /** The store references whose name is also used as a rune. */
  mixedStoreReferences: ReadonlySet<eslint.Scope.Reference>,
  derivedHelperId: string,
  /** The code to look for JSDoc `@type` comments in. `null` to skip it. */
  jsDocCode: string | null,
): Iterable<TransformInfo> {
  // No processing is needed if the user is determined not to be in Runes mode.
  if (svelteParseContext.runes === false) return;
  const scopeManager = result.scopeManager;
  const derivedReferences = scopeManager.globalScope!.through.filter(
    (reference) =>
      reference.identifier.name === "$derived" &&
      !mixedStoreReferences.has(reference as eslint.Scope.Reference),
  );
  if (!derivedReferences.length || storeNames.has("$derived")) {
    return;
  }
  setParent(result);
  for (const ref of derivedReferences) {
    // Find the call through `$derived.deep`, `$derived.deep!`, etc.
    let callee: TSESTree.Node = ref.identifier;
    while (callee.parent && isDerivedCallee(callee.parent)) {
      callee = callee.parent;
    }
    const node = callee.parent;
    if (
      node?.type !== "CallExpression" ||
      node.callee !== callee ||
      node.arguments.length === 0 ||
      node.arguments[0].type === "SpreadElement"
    ) {
      continue;
    }
    const wrapper = getDerivedWrapper(node, result, jsDocCode);
    yield {
      node,
      transform: (ctx, nested) =>
        transformForDollarDerived(
          node,
          derivedHelperId,
          wrapper,
          result.ast.tokens,
          nested,
          ctx,
        ),
    };
  }
}

type DerivedWrapper = {
  /** The argument has an `await` that is not in an inner function. */
  async: boolean;
  /** Wrap the argument in an arrow function. See `transformForDollarDerived()`. */
  arrow: boolean;
};

/** Decide how to wrap the argument of the given `$derived(...)` call. */
function getDerivedWrapper(
  derivedCall: TSESTree.CallExpression,
  result: TSESParseForESLintResult,
  jsDocCode: string | null,
): DerivedWrapper {
  let hasAwait = false;
  let hasFunctionBinding = false;
  let hasUntypedCallback = false;
  visit(derivedCall.arguments[0], null, { inFunction: false, inArrow: false });
  return {
    async: hasAwait,
    arrow:
      hasFunctionBinding ||
      (hasUntypedCallback && hasContextualType(derivedCall, result, jsDocCode)),
  };

  /** Look for the syntax that depends on the code around the argument. */
  function visit(
    node: TSESTree.Node,
    parent: TSESTree.Node | null,
    state: { inFunction: boolean; inArrow: boolean },
  ) {
    let { inFunction, inArrow } = state;
    if (node.type === "AwaitExpression") {
      hasAwait ||= !inFunction && !inArrow;
    } else if (
      node.type === "Super" ||
      (node.type === "MetaProperty" && node.meta.name === "new") ||
      (node.type === "Identifier" &&
        node.name === "arguments" &&
        !isPropertyName(node, parent))
    ) {
      hasFunctionBinding ||= !inFunction;
    } else if (
      node.type === "FunctionExpression" ||
      node.type === "FunctionDeclaration" ||
      node.type === "ArrowFunctionExpression"
    ) {
      hasUntypedCallback ||=
        node.params.some(
          (param) => !("typeAnnotation" in param && param.typeAnnotation),
        ) ||
        // e.g. `function () { return this.a }`
        (node.type === "FunctionExpression" && !hasThisParameter(node));
      if (node.type === "ArrowFunctionExpression") inArrow = true;
      else inFunction = true;
    } else if (
      node.type === "StaticBlock" ||
      // The value of a class field. Its key belongs to the outside.
      (parent?.type === "PropertyDefinition" && parent.value === node)
    ) {
      inFunction = true;
    }
    for (const key of getKeys(node, result.visitorKeys)) {
      for (const child of getNodes(node, key)) {
        visit(child as TSESTree.Node, node, { inFunction, inArrow });
      }
    }
  }

  /** Checks whether the identifier is a name such as `a` in `o.a` and `{ a: 1 }`. */
  function isPropertyName(node: TSESTree.Node, parent: TSESTree.Node | null) {
    return (
      (parent?.type === "MemberExpression" &&
        parent.property === node &&
        !parent.computed) ||
      ((parent?.type === "Property" ||
        parent?.type === "PropertyDefinition" ||
        parent?.type === "MethodDefinition") &&
        parent.key === node &&
        !parent.computed &&
        !(parent.type === "Property" && parent.shorthand))
    );
  }
}

/** Checks whether the function has a `this` parameter. e.g. `function (this: Date) {}` */
function hasThisParameter(node: TSESTree.FunctionExpression): boolean {
  const param = node.params[0];
  return param?.type === "Identifier" && param.name === "this";
}

/** Checks whether the types around the given `$derived(...)` call can give a type to its argument. */
function hasContextualType(
  derivedCall: TSESTree.CallExpression,
  result: TSESParseForESLintResult,
  jsDocCode: string | null,
): boolean {
  if (
    derivedCall.typeArguments ||
    // e.g. `($derived<T>)(...)` and `($derived as F)(...)`
    derivedCall.callee.type === "TSInstantiationExpression" ||
    derivedCall.callee.type === "TSAsExpression" ||
    derivedCall.callee.type === "TSTypeAssertion"
  ) {
    return true;
  }
  // e.g. `/** @type {T} */ ($derived(...))`
  if (jsDocCode != null && hasJSDocCast(derivedCall, result, jsDocCode)) {
    return true;
  }
  let parent: TSESTree.Node = derivedCall.parent;
  while (parent.type === "TSNonNullExpression") parent = parent.parent;
  if (parent.type === "VariableDeclarator") {
    return (
      Boolean(parent.id.typeAnnotation) ||
      (jsDocCode != null &&
        hasJSDocTypeComment(
          // The comment is before `export`.
          parent.parent.parent.type === "ExportNamedDeclaration"
            ? parent.parent.parent
            : parent.parent,
          result,
          jsDocCode,
          RE_JSDOC_CONTEXTUAL_TYPE_TAG,
        ))
    );
  }
  if (parent.type === "PropertyDefinition") {
    return (
      Boolean(parent.typeAnnotation) ||
      (jsDocCode != null &&
        hasJSDocTypeComment(
          parent,
          result,
          jsDocCode,
          RE_JSDOC_CONTEXTUAL_TYPE_TAG,
        ))
    );
  }
  return (
    // e.g. `this.a = $derived(...)`
    parent.type === "AssignmentExpression" ||
    parent.type === "TSSatisfiesExpression" ||
    parent.type === "TSAsExpression" ||
    parent.type === "TSTypeAssertion"
  );
}

/** Checks whether the given node is `$derived` or `$derived.deep`, with or without types such as `$derived.deep!`. */
function isDerivedCallee(node: TSESTree.Node): boolean {
  const callee: TSESTree.Node = skipTypes(node);
  const rune: TSESTree.Node =
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.property.type === "Identifier" &&
    callee.property.name === "deep"
      ? skipTypes(callee.object)
      : callee;
  return rune.type === "Identifier" && rune.name === "$derived";
}

/**
 * Analyze `$props()` with `$bindable()` props.
 * e.g. `let { value = $bindable() }: { value: string } = $props();`
 */
function* analyzeBindableProps(
  result: TSESParseForESLintResult,
  /** The code to look for JSDoc `@type` comments in. `null` to skip it. */
  jsDocCode: string | null,
  svelteParseContext: SvelteParseContext,
): Iterable<TransformInfo> {
  // No processing is needed if the user is determined not to be in Runes mode.
  if (svelteParseContext.runes === false) return;
  for (const statement of result.ast.body) {
    if (statement.type !== "VariableDeclaration") continue;
    for (const decl of statement.declarations) {
      if (decl.id.type !== "ObjectPattern") continue;
      // Also handle `$props()!`.
      const propsCall =
        decl.init?.type === "TSNonNullExpression"
          ? decl.init.expression
          : decl.init;
      if (
        propsCall?.type !== "CallExpression" ||
        propsCall.callee.type !== "Identifier" ||
        propsCall.callee.name !== "$props" ||
        propsCall.arguments.length ||
        // Svelte types `$props()` without type parameters, so `$props<T>()` is not supported.
        // Also, with it the props would take their types from the mapped type.
        propsCall.typeArguments
      ) {
        continue;
      }
      if (
        // Without a type, `$props()` has no useful type.
        !decl.id.typeAnnotation &&
        (jsDocCode == null ||
          !hasJSDocTypeComment(statement, result, jsDocCode))
      ) {
        continue;
      }
      const keys: string[] = [];
      for (const prop of decl.id.properties) {
        if (
          prop.type !== "Property" ||
          prop.value.type !== "AssignmentPattern" ||
          prop.value.right.type !== "CallExpression" ||
          prop.value.right.callee.type !== "Identifier" ||
          prop.value.right.callee.name !== "$bindable"
        ) {
          continue;
        }
        const key = getStaticPropertyKey(prop);
        if (key != null) keys.push(key);
      }
      if (!keys.length) continue;
      yield {
        node: propsCall,
        transform: (ctx) => transformForBindableProps(propsCall, keys, ctx),
      };
    }
  }
}

/**
 * Analyze Svelte v4 style props. e.g. `export let x: string | undefined = undefined;`
 * TypeScript narrows the prop to the type of its default value, but the parent
 * component can pass any value of the declared type. So assign a value of type
 * `any` to the prop right after its declaration to reset the narrowing.
 * e.g. `export let x: T = undefined;` -> `export let x: T = undefined;x = $_any;`
 * svelte2tsx does the same in `propTypeAssertToUserDefined()`.
 */
function analyzeLegacyProps(
  result: TSESParseForESLintResult,
  instanceScriptRange: [number, number] | null,
  svelteParseContext: SvelteParseContext,
  ctx: VirtualTypeScriptContext,
): TransformInfo[] {
  // In runes mode, `export` declares component exports, not props.
  if (svelteParseContext.runes === true) {
    return [];
  }
  const statements = getInstanceStatements(result, instanceScriptRange);

  // Local names exported by `let x; export { x as y }`.
  const exportedLocalNames = new Set<string>();
  for (const statement of statements) {
    if (
      statement.type === "ExportNamedDeclaration" &&
      !statement.declaration &&
      !statement.source &&
      statement.exportKind !== "type"
    ) {
      for (const specifier of statement.specifiers) {
        if (specifier.local.type === "Identifier") {
          exportedLocalNames.add(specifier.local.name);
        }
      }
    }
  }

  const props: { statement: TSESTree.ProgramStatement; names: string[] }[] = [];
  for (const statement of statements) {
    const exported = statement.type === "ExportNamedDeclaration";
    const declaration = exported ? statement.declaration : statement;
    if (
      declaration?.type !== "VariableDeclaration" ||
      (declaration.kind !== "let" && declaration.kind !== "var")
    ) {
      continue;
    }
    const names = declaration.declarations.flatMap((declarator) => {
      const declared = [...extractIdentifierNames(declarator.id)];
      if (exported) return declared;
      // TypeScript types `let x;`, `let x = null;` and `let x = [];` from
      // their assignments, so assigning `any` would make them `any`.
      if (isAutoTypedDeclarator(declarator)) return [];
      return declared.filter((name) => exportedLocalNames.has(name));
    });
    if (names.length) props.push({ statement, names });
  }
  if (!props.length) return [];

  const anyId = ctx.generateUniqueId("any");
  ctx.appendVirtualScript(`declare const ${anyId}: any;`);
  ctx.restoreContext.addRestoreStatementProcess((node, result) => {
    if (
      node.type !== "VariableDeclaration" ||
      !node.declare ||
      node.declarations.length !== 1 ||
      node.declarations[0].id.type !== "Identifier" ||
      node.declarations[0].id.name !== anyId
    ) {
      return false;
    }
    removeVirtualStatement(node, result);
    return true;
  });

  return props.map(({ statement, names }) => ({
    // Use the end of the declaration so that the transforms inside the
    // declaration (e.g. `$derived()`) are not skipped.
    node: {
      ...statement,
      range: [statement.range[1], statement.range[1]],
    },
    transform: (ctx) => {
      ctx.appendOriginal(statement.range[1]);
      const separator = ctx.script.endsWith(";") ? "" : ";";
      // e.g. `a = b = $_any1;`
      ctx.appendVirtualScript(`${separator}${names.join(" = ")} = ${anyId};`);
      ctx.restoreContext.addRestoreStatementProcess((node, result) => {
        if (
          node.type !== "ExpressionStatement" ||
          node.expression.type !== "AssignmentExpression"
        ) {
          return false;
        }
        let expression: TSESTree.Expression = node.expression;
        while (expression.type === "AssignmentExpression") {
          expression = expression.right;
        }
        if (expression.type !== "Identifier" || expression.name !== anyId) {
          return false;
        }
        removeVirtualStatement(node, result);
        return true;
      });
    },
  }));

  /**
   * Checks whether TypeScript types the given variable from its assignments.
   * This is close to `isAutoTypedVariable()` in TypeScript. An exported
   * variable is never auto-typed.
   */
  function isAutoTypedDeclarator(declarator: TSESTree.VariableDeclarator) {
    if (declarator.id.type !== "Identifier" || declarator.id.typeAnnotation) {
      return false;
    }
    const init = declarator.init;
    return (
      !init ||
      (init.type === "Literal" && init.value === null) ||
      (init.type === "Identifier" && init.name === "undefined") ||
      (init.type === "ArrayExpression" && !init.elements.length)
    );
  }

  /** Extract identifier names from the given pattern. */
  function* extractIdentifierNames(node: TSESTree.Node): Iterable<string> {
    if (node.type === "Identifier") {
      yield node.name;
    } else if (node.type === "ObjectPattern") {
      for (const prop of node.properties) {
        yield* extractIdentifierNames(
          prop.type === "Property" ? prop.value : prop,
        );
      }
    } else if (node.type === "ArrayPattern") {
      for (const element of node.elements) {
        if (element) yield* extractIdentifierNames(element);
      }
    } else if (node.type === "AssignmentPattern") {
      yield* extractIdentifierNames(node.left);
    } else if (node.type === "RestElement") {
      yield* extractIdentifierNames(node.argument);
    }
  }

  /** Remove the given virtual statement and its scope information. */
  function removeVirtualStatement(
    node: TSESTree.ProgramStatement,
    result: TSESParseForESLintResult,
  ) {
    const program = result.ast;
    program.body.splice(program.body.indexOf(node), 1);
    removeAllScopeAndVariableAndReference(node, {
      visitorKeys: result.visitorKeys,
      scopeManager: result.scopeManager as eslint.Scope.ScopeManager,
    });
  }
}

/**
 * Get the static key of the given property as a string.
 * e.g. `a`, `'a'`, `1`, `['a']`, `` [`a`] ``
 */
function getStaticPropertyKey(prop: TSESTree.Property): string | null {
  const key = prop.key;
  if (key.type === "Identifier") {
    return prop.computed ? null : key.name;
  }
  if (key.type === "Literal") {
    return typeof key.value === "string" || typeof key.value === "number"
      ? String(key.value)
      : null;
  }
  if (
    key.type === "TemplateLiteral" &&
    key.expressions.length === 0 &&
    key.quasis.length === 1 &&
    key.quasis[0].value.cooked != null
  ) {
    return key.quasis[0].value.cooked;
  }
  return null;
}

/**
 * Checks whether the given statement or class field has a JSDoc comment with a `@type` tag.
 * e.g. `/** @type {Props} *\/ let { value = $bindable() } = $props();`
 * Other comments may be between them, like TypeScript allows.
 */
function hasJSDocTypeComment(
  statement: TSESTree.Node,
  result: TSESParseForESLintResult,
  code: string,
  tag = RE_JSDOC_TYPE_TAG,
): boolean {
  const comments = result.ast.comments ?? [];
  let end = statement.range[0];
  for (let index = comments.length - 1; index >= 0; index--) {
    const comment = comments[index];
    if (comment.range[1] > end) continue;
    // Stop at code between the comment and the statement.
    if (code.slice(comment.range[1], end).trim()) return false;
    if (
      comment.type === "Block" &&
      comment.value.startsWith("*") &&
      tag.test(comment.value)
    ) {
      return true;
    }
    end = comment.range[0];
  }
  return false;
}

/**
 * Checks whether the given expression is in a JSDoc cast. e.g. `/** @type {T} *\/ ($derived(...))`
 * TypeScript only reads the cast when the comment is just before the parentheses.
 */
function hasJSDocCast(
  node: TSESTree.Node,
  result: TSESParseForESLintResult,
  code: string,
): boolean {
  const comments = result.ast.comments ?? [];
  for (let index = comments.length - 1; index >= 0; index--) {
    const comment = comments[index];
    if (comment.range[1] > node.range[0]) continue;
    const between = code.slice(comment.range[1], node.range[0]);
    return (
      RE_OPEN_PARENTHESES.test(between) &&
      comment.type === "Block" &&
      comment.value.startsWith("*") &&
      RE_JSDOC_TYPE_TAG.test(comment.value)
    );
  }
  return false;
}

/**
 * Transform for `$props()` to `$props("key1", "key2")`.
 * The keys are the `$bindable()` props.
 * The `$props` overload gives these props `T[P] | undefined`,
 * because a `$bindable()` default is not useless even if the prop type is not optional.
 * See https://github.com/sveltejs/eslint-plugin-svelte/issues/1447
 */
function transformForBindableProps(
  propsCall: TSESTree.CallExpression,
  keys: string[],
  ctx: VirtualTypeScriptContext,
) {
  const argsText = keys.map((key) => JSON.stringify(key)).join(",");
  ctx.appendOriginal(propsCall.range[1] - 1);
  ctx.appendVirtualScript(argsText);

  ctx.restoreContext.addRestoreExpressionProcess<TSESTree.CallExpression>({
    target: "CallExpression" as TSESTree.AST_NODE_TYPES.CallExpression,
    restore: (node) => {
      if (
        // The restored range is the same as the range of the original `$props()`.
        node.range[0] !== propsCall.range[0] ||
        node.range[1] !== propsCall.range[1] ||
        node.callee.type !== "Identifier" ||
        node.callee.name !== "$props" ||
        node.arguments.length !== keys.length ||
        node.arguments.some(
          (arg, index) => arg.type !== "Literal" || arg.value !== keys[index],
        )
      ) {
        return false;
      }
      node.arguments = [];
      return true;
    },
  });
}

/**
 * Analyze the render scopes.
 * Transform source code to provide the correct type information in the HTML templates.
 */
function analyzeRenderScopes(
  code: SvelteTypeScriptCode,
  ctx: VirtualTypeScriptContext,
  analyzeInTemplate: () => void,
) {
  ctx.appendOriginal(code.script.length);
  const renderFunctionName = ctx.generateUniqueId("render");
  // Start on a new line. The script may end without a line break, e.g.
  // `<script lang="ts">let a = 1</script>` at the end of the file, and the
  // last statement must not continue into the render function.
  ctx.appendVirtualScript(`\nexport function ${renderFunctionName}(){`);
  analyzeInTemplate();
  ctx.appendOriginal(code.script.length + code.render.length);
  ctx.appendVirtualScript(`}`);
  ctx.restoreContext.addRestoreStatementProcess((node, result) => {
    if (
      node.type !== "ExportNamedDeclaration" ||
      node.declaration?.type !== "FunctionDeclaration" ||
      node.declaration?.id?.name !== renderFunctionName
    ) {
      return false;
    }
    const program = result.ast;
    program.body.splice(
      program.body.indexOf(node),
      1,
      ...node.declaration.body.body,
    );
    for (const body of node.declaration.body.body) {
      body.parent = program;
    }

    const scopeManager = result.scopeManager as eslint.Scope.ScopeManager;
    removeFunctionScope(node.declaration, scopeManager);
    return true;
  });
}

/**
 * Applies the given transforms.
 * Note that intersecting transformations are not applied.
 */
function applyTransforms(
  transforms: TransformInfo[],
  ctx: VirtualTypeScriptContext,
) {
  transforms.sort(
    (a, b) =>
      a.node.range[0] - b.node.range[0] ||
      // Apply a zero-width transform before a transform that starts at the same position.
      a.node.range[1] - b.node.range[1],
  );

  let index = 0;
  while (index < transforms.length) {
    const transform = transforms[index++];
    const nested: TransformInfo[] = [];
    while (
      index < transforms.length &&
      transforms[index].node.range[0] < transform.node.range[1]
    ) {
      nested.push(transforms[index++]);
    }
    transform.transform(ctx, nested);
  }
}

/**
 * Transform for `$: id = ...` to `$: let id = ...`
 */
function transformForDeclareReactiveVar(
  statement: TSESTree.LabeledStatement,
  id: TSESTree.Identifier | TSESTree.ArrayPattern | TSESTree.ObjectPattern,
  expression: TSESTree.AssignmentExpression,
  tokens: TSESTree.Token[],
  ctx: VirtualTypeScriptContext,
): void {
  // e.g.
  //  From:
  //  $: id = x + y;
  //
  //  To:
  //  $: let id = fn()
  //  function fn () { let tmp; return (tmp = x + y); }
  //
  //
  //  From:
  //  $: ({id} = foo);
  //
  //  To:
  //  $: let {id} = fn()
  //  function fn () { let tmp; return (tmp = foo); }

  /**
   * The opening paren tokens for
   * `$: ({id} = foo);`
   *     ^
   */
  const openParens: TSESTree.Token[] = [];
  /**
   * The equal token for
   * `$: ({id} = foo);`
   *           ^
   */
  let eq: TSESTree.Token | null = null;
  /**
   * The closing paren tokens for
   * `$: ({id} = foo);`
   *                ^
   */
  const closeParens: TSESTree.Token[] = [];
  /**
   * The closing paren token for
   * `$: id = (foo);`
   *              ^
   */
  let expressionCloseParen: TSESTree.Token | null = null;
  const startIndex = sortedLastIndex(
    tokens,
    (target) => target.range[0] - statement.range[0],
  );
  for (let index = startIndex; index < tokens.length; index++) {
    const token = tokens[index];
    if (statement.range[1] <= token.range[0]) {
      break;
    }
    if (token.range[1] <= statement.range[0]) {
      continue;
    }
    if (token.value === "(" && token.range[1] <= expression.range[0]) {
      openParens.push(token);
    }
    if (
      token.value === "=" &&
      expression.left.range[1] <= token.range[0] &&
      token.range[1] <= expression.right.range[0]
    ) {
      eq = token;
    }
    if (token.value === ")") {
      if (expression.range[1] <= token.range[0]) {
        closeParens.push(token);
      } else if (expression.right.range[1] <= token.range[0]) {
        expressionCloseParen = token;
      }
    }
  }

  const functionId = ctx.generateUniqueId("reactiveVariableScopeFunction");
  const tmpVarId = ctx.generateUniqueId("tmpVar");
  for (const token of openParens) {
    ctx.appendOriginal(token.range[0]);
    ctx.skipOriginalOffset(token.range[1] - token.range[0]);
  }
  ctx.appendOriginal(expression.range[0]);
  ctx.skipUntilOriginalOffset(id.range[0]);
  ctx.appendVirtualScript("let ");
  ctx.appendOriginal(eq ? eq.range[1] : expression.right.range[0]);
  ctx.appendVirtualScript(
    `${functionId}();\nfunction ${functionId}(){let ${tmpVarId};return (${tmpVarId} = `,
  );
  ctx.appendOriginal(expression.right.range[1]);
  ctx.appendVirtualScript(`)`);
  for (const token of closeParens) {
    ctx.appendOriginal(token.range[0]);
    ctx.skipOriginalOffset(token.range[1] - token.range[0]);
  }
  ctx.appendOriginal(statement.range[1]);
  ctx.appendVirtualScript(`}`);

  ctx.restoreContext.addRestoreStatementProcess((node, result) => {
    if (node.type !== "SvelteReactiveStatement") {
      return false;
    }
    const reactiveStatement = node as never as TSESTree.LabeledStatement;
    if (
      reactiveStatement.body.type !== "VariableDeclaration" ||
      reactiveStatement.body.kind !== "let" ||
      reactiveStatement.body.declarations.length !== 1
    ) {
      return false;
    }
    const [idDecl] = reactiveStatement.body.declarations;
    if (
      idDecl.type !== "VariableDeclarator" ||
      idDecl.id.type !== id.type ||
      idDecl.init?.type !== "CallExpression" ||
      idDecl.init.callee.type !== "Identifier" ||
      idDecl.init.callee.name !== functionId
    ) {
      return false;
    }
    const program = result.ast;
    const nextIndex = program.body.indexOf(reactiveStatement) + 1;
    const fnDecl = program.body[nextIndex];
    if (
      !fnDecl ||
      fnDecl.type !== "FunctionDeclaration" ||
      fnDecl.id.name !== functionId ||
      fnDecl.body.body.length !== 2 ||
      fnDecl.body.body[0].type !== "VariableDeclaration" ||
      fnDecl.body.body[1].type !== "ReturnStatement"
    ) {
      return false;
    }
    const tmpVarDeclaration = fnDecl.body.body[0];
    if (
      tmpVarDeclaration.declarations.length !== 1 ||
      tmpVarDeclaration.declarations[0].type !== "VariableDeclarator"
    ) {
      return false;
    }
    const tempVarDeclId = tmpVarDeclaration.declarations[0].id;
    if (
      tempVarDeclId.type !== "Identifier" ||
      tempVarDeclId.name !== tmpVarId
    ) {
      return false;
    }
    const returnStatement = fnDecl.body.body[1];
    const assignment = returnStatement.argument;
    if (
      assignment?.type !== "AssignmentExpression" ||
      assignment.left.type !== "Identifier" ||
      assignment.right.type !== expression.right.type
    ) {
      return false;
    }
    const tempLeft = assignment.left;
    // Remove function declaration
    program.body.splice(nextIndex, 1);
    // Restore expression statement
    assignment.left = idDecl.id;
    assignment.loc = {
      start: idDecl.id.loc.start,
      end: expressionCloseParen
        ? expressionCloseParen.loc.end
        : assignment.right.loc.end,
    };
    assignment.range = [
      idDecl.id.range[0],
      expressionCloseParen
        ? expressionCloseParen.range[1]
        : assignment.right.range[1],
    ];
    idDecl.id.parent = assignment;
    const newBody: TSESTree.ExpressionStatement = {
      type: "ExpressionStatement" as TSESTree.ExpressionStatement["type"],
      expression: assignment,
      directive: undefined,
      loc: statement.body.loc,
      range: statement.body.range,
      parent: reactiveStatement,
    };
    assignment.parent = newBody;
    reactiveStatement.body = newBody;
    // Restore statement end location
    reactiveStatement.range[1] = returnStatement.range[1];
    reactiveStatement.loc.end.line = returnStatement.loc.end.line;
    reactiveStatement.loc.end.column = returnStatement.loc.end.column;

    // Restore tokens
    addElementsToSortedArray(
      program.tokens,
      [...openParens, ...closeParens],
      (a, b) => a.range[0] - b.range[0],
    );

    const scopeManager = result.scopeManager as eslint.Scope.ScopeManager;
    removeAllScopeAndVariableAndReference(tmpVarDeclaration, {
      visitorKeys: result.visitorKeys,
      scopeManager,
    });
    removeFunctionScope(fnDecl, scopeManager);

    const scope = getProgramScope(scopeManager);
    for (const reference of getAllReferences(idDecl.id, scope)) {
      reference.writeExpr = assignment.right as ESTree.Expression;
    }

    removeIdentifierReference(tempLeft, scope);
    removeIdentifierVariable(tempVarDeclId, scope);

    removeIdentifierReference(idDecl.init.callee, scope);
    removeIdentifierVariable(idDecl.id, scope);
    return true;
  });
}

/**
 * Transform for `$: ...` to `$: function foo(){...}`
 */
function transformForReactiveStatement(
  statement: TSESTree.LabeledStatement,
  ctx: VirtualTypeScriptContext,
) {
  const functionId = ctx.generateUniqueId("reactiveStatementScopeFunction");
  const originalBody = statement.body;
  ctx.appendOriginal(originalBody.range[0]);
  ctx.appendVirtualScript(`export function ${functionId}(){`);
  ctx.appendOriginal(originalBody.range[1]);
  ctx.appendVirtualScript(`}`);
  ctx.appendOriginal(statement.range[1]);

  ctx.restoreContext.addRestoreStatementProcess((node, result) => {
    if (node.type !== "SvelteReactiveStatement") {
      return false;
    }
    const reactiveStatement = node as never as TSESTree.LabeledStatement;
    const body = reactiveStatement.body;
    if (
      body.type !== "ExportNamedDeclaration" ||
      body.declaration?.type !== "FunctionDeclaration" ||
      body.declaration?.id?.name !== functionId
    ) {
      return false;
    }
    reactiveStatement.body = body.declaration.body.body[0];
    reactiveStatement.body.parent = reactiveStatement;

    const scopeManager = result.scopeManager as eslint.Scope.ScopeManager;
    removeFunctionScope(body.declaration, scopeManager);
    return true;
  });
}

/**
 * Transform for `$derived(expr)` (and `$derived.deep(expr)`) to `$derived((()=>{ type This = typeof this;  return fn(); function fn (this: This) { return (expr) } })())`.
 * The hoisted function resets the narrowing of all variables.
 *
 * With `wrapper.arrow`, transform to `$derived(fn(() => (expr)))`.
 * This keeps `super`, `arguments` and the contextual type of `expr`,
 * but it does not reset the narrowing of variables that are not assigned later.
 *
 * With `wrapper.async`, the inner function is async and its result is awaited.
 */
function transformForDollarDerived(
  derivedCall: TSESTree.CallExpression,
  helperId: string,
  wrapper: DerivedWrapper,
  tokens: TSESTree.Token[],
  nested: TransformInfo[],
  ctx: VirtualTypeScriptContext,
) {
  const [start, end] = getDerivedArgumentRange(derivedCall, tokens);
  const awaitKeyword = wrapper.async ? "await " : "";
  const asyncKeyword = wrapper.async ? "async " : "";
  const functionId = ctx.generateUniqueId("$derivedFunction");
  const thisTypeId = ctx.generateUniqueId("$This");
  ctx.appendOriginal(start);
  ctx.appendVirtualScript(
    wrapper.arrow
      ? `${awaitKeyword}${helperId}(${asyncKeyword}() => (`
      : `${awaitKeyword}(()=>{type ${thisTypeId} = typeof this; return ${functionId}();${asyncKeyword}function ${functionId}(this: ${thisTypeId}){return (`,
  );

  // Add this before the nested ones, because the outer call is restored first.
  ctx.restoreContext.addRestoreExpressionProcess<TSESTree.CallExpression>({
    target: "CallExpression" as TSESTree.AST_NODE_TYPES.CallExpression,
    restore: (node, result) => {
      if (!isDerivedCallee(node.callee)) {
        return false;
      }
      const wrapperCall =
        wrapper.async && node.arguments[0]?.type === "AwaitExpression"
          ? node.arguments[0].argument
          : node.arguments[0];
      if (wrapperCall?.type !== "CallExpression") {
        return false;
      }
      const scopeManager = result.scopeManager as eslint.Scope.ScopeManager;
      const scope = getScopeFromNode(scopeManager, node as ESTree.Node);
      const expr = wrapper.arrow
        ? unwrapArrow(wrapperCall, scope, scopeManager)
        : unwrapFunction(wrapperCall, scopeManager);
      if (!expr) {
        return false;
      }
      node.arguments[0] = expr.node;
      expr.node.parent = node;
      putReferencesAfterCallee(expr.references, node.callee, scope);
      return true;
    },
  });

  applyTransforms(
    nested.filter(({ node }) => start <= node.range[0] && node.range[1] <= end),
    ctx,
  );
  ctx.appendOriginal(end);
  ctx.appendVirtualScript(wrapper.arrow ? "))" : ")}})()");

  /** Get `expr` from `fn(() => (expr))`, and remove the scope of the arrow function. */
  function unwrapArrow(
    wrapperCall: TSESTree.CallExpression,
    scope: eslint.Scope.Scope,
    scopeManager: eslint.Scope.ScopeManager,
  ): UnwrappedExpression | null {
    const fn = wrapperCall.arguments[0];
    if (
      wrapperCall.callee.type !== "Identifier" ||
      wrapperCall.callee.name !== helperId ||
      fn?.type !== "ArrowFunctionExpression" ||
      fn.body.type === "BlockStatement"
    ) {
      return null;
    }
    removeIdentifierReference(wrapperCall.callee, scope);
    const references = [...scopeManager.acquire(fn as ESTree.Node)!.references];
    removeFunctionScope(fn, scopeManager);
    return { node: fn.body, references };
  }

  /** Get `expr` from the hoisted function, and remove the scopes of the functions. */
  function unwrapFunction(
    wrapperCall: TSESTree.CallExpression,
    scopeManager: eslint.Scope.ScopeManager,
  ): UnwrappedExpression | null {
    if (
      wrapperCall.arguments.length !== 0 ||
      wrapperCall.callee.type !== "ArrowFunctionExpression" ||
      wrapperCall.callee.body.type !== "BlockStatement" ||
      wrapperCall.callee.body.body.length !== 3
    ) {
      return null;
    }
    const [thisTypeNode, returnNode, fnNode] = wrapperCall.callee.body.body;
    if (
      thisTypeNode.type !== "TSTypeAliasDeclaration" ||
      thisTypeNode.id.name !== thisTypeId ||
      returnNode.type !== "ReturnStatement" ||
      returnNode.argument?.type !== "CallExpression" ||
      returnNode.argument.callee.type !== "Identifier" ||
      returnNode.argument.callee.name !== functionId ||
      fnNode.type !== "FunctionDeclaration" ||
      fnNode.id.name !== functionId ||
      fnNode.body.body.length !== 1 ||
      fnNode.body.body[0].type !== "ReturnStatement" ||
      !fnNode.body.body[0].argument ||
      fnNode.params[0]?.type !== "Identifier" ||
      fnNode.params[0].typeAnnotation?.typeAnnotation.type !==
        "TSTypeReference" ||
      fnNode.params[0].typeAnnotation.typeAnnotation.typeName.type !==
        "Identifier"
    ) {
      return null;
    }
    const fnScope = scopeManager.acquire(fnNode as ESTree.Node)!;
    removeIdentifierVariable(fnNode.params[0], fnScope);
    removeIdentifierReference(
      fnNode.params[0].typeAnnotation.typeAnnotation.typeName,
      fnScope,
    );
    const references = [...fnScope.references];
    removeFunctionScope(fnNode, scopeManager);
    const arrowScope = scopeManager.acquire(wrapperCall.callee as ESTree.Node)!;
    removeIdentifierVariable(thisTypeNode.id, arrowScope);
    removeIdentifierReference(returnNode.argument.callee, arrowScope);
    removeFunctionScope(wrapperCall.callee, scopeManager);
    return { node: fnNode.body.body[0].argument, references };
  }
}

type UnwrappedExpression = {
  node: TSESTree.Expression;
  /** The references in the scope of the wrapper, in the order typescript-eslint visits them. */
  references: eslint.Scope.Reference[];
};

/**
 * Put the references of the argument right after the ones of the callee, and keep their order.
 * typescript-eslint visits the callee, the arguments, and then the type arguments,
 * so the order is not always the order in the code.
 */
function putReferencesAfterCallee(
  references: eslint.Scope.Reference[],
  callee: TSESTree.Node,
  scope: eslint.Scope.Scope,
) {
  const moved = new Set(references);
  const rest = scope.references.filter((ref) => !moved.has(ref));
  let index = 0;
  rest.forEach(({ identifier }, i) => {
    if (
      callee.range[0] <= identifier.range![0] &&
      identifier.range![1] <= callee.range[1]
    ) {
      index = i + 1;
    }
  });
  rest.splice(index, 0, ...references);
  scope.references.splice(0, scope.references.length, ...rest);
}

/**
 * Get the range of the first argument with the parentheses and the comments before it,
 * so that a JSDoc cast such as `/** @type {const} *\/ ([1])` stays with its expression.
 */
function getDerivedArgumentRange(
  derivedCall: TSESTree.CallExpression,
  tokens: TSESTree.Token[],
): [number, number] {
  const argument = derivedCall.arguments[0];
  let before = tokens.findIndex((t) => t.range[0] >= argument.range[0]) - 1;
  let after = tokens.findIndex((t) => t.range[0] >= argument.range[1]);
  let end = argument.range[1];
  while (
    tokens[before].value === "(" &&
    tokens[after].value === ")" &&
    // The last `)` belongs to the call.
    tokens[after].range[1] < derivedCall.range[1]
  ) {
    end = tokens[after].range[1];
    before--;
    after++;
  }
  return [tokens[before].range[1], end];
}

/** Remove function scope and marge child scopes to upper scope */
function removeFunctionScope(
  node:
    | TSESTree.FunctionDeclaration
    | TSESTree.FunctionExpression
    | TSESTree.ArrowFunctionExpression,
  scopeManager: eslint.Scope.ScopeManager,
) {
  const scope = scopeManager.acquire(node as ESTree.Node)!;
  const upper = scope.upper!;
  // Remove render function variable
  if (node.id) {
    removeIdentifierVariable(node.id, upper);
    removeIdentifierReference(node.id, upper);
  }

  replaceScope(scopeManager, scope, scope.childScopes);
  // Marge scope
  // * marge variables
  for (const variable of scope.variables) {
    if (variable.name === "arguments" && variable.defs.length === 0) {
      continue;
    }
    const upperVariable = upper.set.get(variable.name);
    if (upperVariable) {
      addElementsToSortedArray(
        upperVariable.identifiers,
        variable.identifiers,
        (a, b) => a.range![0] - b.range![0],
      );
      addElementsToSortedArray(
        upperVariable.defs,
        variable.defs,
        (a, b) => a.node.range![0] - b.node.range![0],
      );
      addAllReferences(upperVariable.references, variable.references);
    } else {
      upper.set.set(variable.name, variable);
      addVariable(upper.variables, variable);
      variable.scope = upper;
    }
    for (const reference of variable.references) {
      if (reference.from === scope) {
        reference.from = upper;
      }
      reference.resolved = upperVariable || variable;
    }
  }
  // * marge references
  addAllReferences(upper.references, scope.references);
  for (const reference of scope.references) {
    if (reference.from === scope) {
      reference.from = upper;
    }
  }
}
