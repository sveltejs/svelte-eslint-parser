import { KEYS } from "../visitor-keys.js";
import { Context } from "../context/index.js";
import {
  fixErrorLocation,
  fixLocationsFromRanges,
} from "../context/fix-locations.js";
import type {
  Comment,
  SourceLocation,
  SvelteProgram,
  SvelteScriptElement,
  SvelteStyleElement,
  Token,
} from "../ast/index.js";
import type { Program } from "estree";
import type * as eslintScope from "eslint-scope";
import type * as eslint from "eslint";
import type { Rule, Node } from "postcss";
import type {
  Node as SelectorNode,
  Root as SelectorRoot,
} from "postcss-selector-parser";
import { parseScript, parseScriptInSvelte } from "./script.js";
import {
  fixInsertedSemicolonError,
  removeInsertedSemicolons,
} from "./script-separators.js";
import type * as SvAST from "./svelte-ast-types.js";
import type * as Compiler from "./svelte-ast-types-for-v5.js";
import { sortNodes } from "./sort.js";
import { parseTemplateWithContext } from "./template.js";
import {
  analyzePropsScope,
  analyzeReactiveScope,
  analyzeSnippetsScope,
  analyzeStoreScope,
} from "./analyze-scope.js";
import { ParseError } from "../errors.js";
import {
  parseTypeScript,
  parseTypeScriptInSvelte,
} from "./typescript/index.js";
import { addReference } from "../scope/index.js";
import {
  parseStyleContext,
  parseSelector,
  type StyleContext,
  type StyleContextNoStyleElement,
  type StyleContextParseError,
  type StyleContextSuccess,
  type StyleContextUnknownLang,
  styleNodeLoc,
  styleNodeRange,
  styleSelectorNodeLoc,
} from "./style-context.js";
import { getGlobalsForSvelte, getGlobalsForSvelteScript } from "./globals.js";
import type { NormalizedParserOptions } from "./parser-options.js";
import { isTypeScript, normalizeParserOptions } from "./parser-options.js";
import {
  getFragmentFromRoot,
  getInstanceFromRoot,
  getInstanceScriptRange,
  getModuleScriptRange,
} from "./compat.js";
import {
  hasRuneReference,
  hasTopLevelAwait,
  resolveSvelteParseContextForSvelte,
  resolveSvelteParseContextForSvelteScript,
  type SvelteParseContext,
} from "./svelte-parse-context.js";
import type { SvelteConfig } from "../svelte-config/index.js";
import { resolveSvelteConfigFromOption } from "../svelte-config/index.js";
import { getESLintScope } from "./eslint-scope.js";
import { rememberParserOptions } from "../ts-sys-hook.js";

const RE_NON_WORD_CHAR = /^[^\w$]$/iu;

export {
  StyleContext,
  StyleContextNoStyleElement,
  StyleContextParseError,
  StyleContextSuccess,
  StyleContextUnknownLang,
};

export interface ESLintProgram extends Program {
  comments: Comment[];
  tokens: Token[];
}
/**
 * The parsing result of ESLint custom parsers.
 */
export interface ESLintExtendedProgram {
  ast: ESLintProgram;
  services?: Record<string, any>;
  visitorKeys?: { [type: string]: string[] };
  scopeManager?: eslint.Scope.ScopeManager;

  // For debug
  // The code used to parse the script.
  _virtualScriptCode?: string;
}
type ParseResult = {
  ast: SvelteProgram;
  services: Record<string, any> &
    (
      | {
          isSvelte: true;
          isSvelteScript: false;
          getSvelteHtmlAst: () => SvAST.Fragment | Compiler.Fragment;
          getStyleContext: () => StyleContext;
          getStyleSelectorAST: (rule: Rule) => SelectorRoot;
          styleNodeLoc: (node: Node) => Partial<SourceLocation>;
          styleNodeRange: (
            node: Node,
          ) => [number | undefined, number | undefined];
          styleSelectorNodeLoc: (node: SelectorNode) => Partial<SourceLocation>;
          svelteParseContext: SvelteParseContext;
        }
      | {
          isSvelte: false;
          isSvelteScript: true;
          svelteParseContext: SvelteParseContext;
        }
    );
  visitorKeys: { [type: string]: string[] };
  scopeManager: eslint.Scope.ScopeManager;
};
/**
 * Parse source code
 */
export function parseForESLint(code: string, options?: any): ParseResult {
  const svelteConfig = resolveSvelteConfigFromOption(options);
  const parserOptions = normalizeParserOptions(options);

  // Keep the `ts.sys` hook in sync with the parser/svelte config ESLint is
  // currently using. The latest set wins for any in-process TS read.
  rememberParserOptions(parserOptions);

  if (
    parserOptions.filePath &&
    (parserOptions.filePath.endsWith(".svelte.js") ||
      parserOptions.filePath.endsWith(".svelte.ts"))
  ) {
    const svelteParseContext =
      resolveSvelteParseContextForSvelteScript(svelteConfig);
    return parseAsScript(code, parserOptions, svelteParseContext);
  }

  return parseAsSvelte(code, svelteConfig, parserOptions);
}

/**
 * Parse source code as svelte component
 */
function parseAsSvelte(
  code: string,
  svelteConfig: SvelteConfig | null,
  parserOptions: NormalizedParserOptions,
): ParseResult {
  const { ctx, template: resultTemplate } = parseTemplateWithContext(
    new Context(code, parserOptions),
  );

  const svelteParseContext = resolveSvelteParseContextForSvelte(
    svelteConfig,
    parserOptions,
    resultTemplate.svelteAst,
  );

  const moduleScriptRange = getModuleScriptRange(resultTemplate.svelteAst);
  const instanceScriptRange = getInstanceScriptRange(resultTemplate.svelteAst);
  const scriptRanges = {
    module: moduleScriptRange,
    instance: instanceScriptRange,
  };
  const scripts = ctx.sourceCode.scripts;
  let resultScript: ESLintExtendedProgram;
  try {
    resultScript = ctx.isTypeScript()
      ? parseTypeScriptInSvelte(
          scripts.getCurrentVirtualCodeInfo(),
          scripts.attrs,
          parserOptions,
          {
            slots: ctx.slots,
            svelteParseContext,
            instanceScriptRange,
            moduleScriptRange,
            instanceGenerics: ctx.instanceGenerics,
            insertedSemicolonIndexes: scripts.insertedSemicolonIndexes,
          },
        )
      : parseScriptInSvelte(
          scripts.getCurrentVirtualCode(),
          scripts.attrs,
          parserOptions,
        );
  } catch (e) {
    fixInsertedSemicolonError(e, scripts.insertedSemicolonIndexes);
    if (scripts.hasInsertedLineBreaks) {
      fixErrorLocation(e, scripts.getCurrentVirtualCode(), ctx);
    }
    throw e;
  }

  removeInsertedSemicolons(resultScript, scripts.insertedSemicolonIndexes);
  ctx.scriptLet.restore(resultScript);
  if (scripts.hasInsertedLineBreaks) {
    fixLocationsFromRanges(
      resultScript.ast,
      resultScript.ast.tokens,
      resultScript.ast.comments,
      resultScript.visitorKeys,
      ctx,
    );
  }
  ctx.fixLineCommentsAtScriptEnd(resultScript.ast.comments);
  ctx.tokens.push(...resultScript.ast.tokens);
  ctx.comments.push(...resultScript.ast.comments);
  sortNodes(ctx.comments);
  sortNodes(ctx.tokens);
  extractTokens(ctx);
  analyzeStoreScope(
    resultScript.scopeManager!,
    svelteParseContext,
    scriptRanges,
  );
  analyzeReactiveScope(resultScript.scopeManager!);
  analyzeStoreScope(
    resultScript.scopeManager!,
    svelteParseContext,
    scriptRanges,
  ); // for reactive vars
  analyzeSnippetsScope(ctx.snippets, resultScript.scopeManager!);
  // Check it before the rune names are added as global variables.
  const runeReferenced =
    svelteParseContext.runes == null &&
    hasRuneReference(resultScript.scopeManager!, scriptRanges);

  // Add $$xxx variable
  addGlobalVariables(
    resultScript.scopeManager!,
    getGlobalsForSvelte(svelteParseContext),
  );

  const ast = resultTemplate.ast;

  const statements = [...resultScript.ast.body];

  ast.sourceType = resultScript.ast.sourceType;

  const scriptElements = ast.body.filter(
    (b): b is SvelteScriptElement => b.type === "SvelteScriptElement",
  );
  const instance = getInstanceFromRoot(resultTemplate.svelteAst);
  for (let index = 0; index < scriptElements.length; index++) {
    const body = scriptElements[index];
    let statement = statements[0];

    while (
      statement &&
      body.range[0] <= statement.range![0] &&
      (statement.range![1] <= body.range[1] ||
        index === scriptElements.length - 1)
    ) {
      (statement as any).parent = body;
      body.body.push(statement);
      statements.shift();
      statement = statements[0];
    }
    if (body.range[0] === instance?.start) {
      analyzePropsScope(body, resultScript.scopeManager!, svelteParseContext);
    }
  }
  if (statements.length) {
    throw new ParseError(
      "The script is unterminated",
      statements[0].range![1],
      ctx,
    );
  }

  const styleElement = ast.body.find(
    (b): b is SvelteStyleElement => b.type === "SvelteStyleElement",
  );
  let styleContext: StyleContext | null = null;
  const selectorASTs: Map<Rule, SelectorRoot> = new Map();

  resultScript.ast = ast as any;
  resultScript.services = Object.assign(resultScript.services || {}, {
    isSvelte: true,
    isSvelteScript: false,
    getSvelteHtmlAst() {
      return getFragmentFromRoot(resultTemplate.svelteAst);
    },
    getStyleContext() {
      if (styleContext === null) {
        styleContext = parseStyleContext(styleElement, ctx);
      }
      return styleContext;
    },
    getStyleSelectorAST(rule: Rule) {
      const cached = selectorASTs.get(rule);
      if (cached !== undefined) {
        return cached;
      }
      const ast = parseSelector(
        rule,
        ctx,
        styleContext?.status === "success" &&
          styleContext.sourceLang === "scss",
      );
      selectorASTs.set(rule, ast);
      return ast;
    },
    styleNodeLoc,
    styleNodeRange,
    styleSelectorNodeLoc,
    svelteParseContext: {
      ...svelteParseContext,
      // The compiler decides if runes mode is used after parsing.
      runes:
        svelteParseContext.runes ??
        (runeReferenced || hasTopLevelAwait(resultScript.ast)),
    },
  });
  resultScript.visitorKeys = { ...KEYS, ...resultScript.visitorKeys };

  return resultScript as any;
}

/**
 * Parse source code as script
 */
function parseAsScript(
  code: string,
  parserOptions: NormalizedParserOptions,
  svelteParseContext: SvelteParseContext,
): ParseResult {
  const lang = parserOptions.filePath?.split(".").pop();
  const resultScript = isTypeScript(parserOptions, lang)
    ? parseTypeScript(code, { lang }, parserOptions, svelteParseContext)
    : parseScript(code, { lang }, parserOptions);

  // Add $$xxx variable
  addGlobalVariables(
    resultScript.scopeManager!,
    getGlobalsForSvelteScript(svelteParseContext),
  );

  resultScript.services = Object.assign(resultScript.services || {}, {
    isSvelte: false,
    isSvelteScript: true,
    svelteParseContext,
  });
  resultScript.visitorKeys = { ...KEYS, ...resultScript.visitorKeys };
  return resultScript as any;
}

function addGlobalVariables(
  scopeManager: eslint.Scope.ScopeManager,
  globals: readonly string[],
) {
  const globalScope = scopeManager.globalScope!;
  for (const globalName of globals) {
    if (globalScope.set.has(globalName)) continue;

    // eslint-disable-next-line @typescript-eslint/naming-convention -- class name
    const { Variable } = getESLintScope();
    const variable = new Variable(globalName, globalScope as eslintScope.Scope);
    variable.name = globalName;
    (variable as any).scope = globalScope;
    globalScope.variables.push(variable);
    globalScope.set.set(globalName, variable);
    globalScope.through = globalScope.through.filter((reference) => {
      if (reference.identifier.name === globalName) {
        // Links the variable and the reference.
        // And this reference is removed from `Scope#through`.
        reference.resolved = variable;
        addReference(variable.references, reference);
        return false;
      }
      return true;
    });
  }
}

/** Extract tokens */
function extractTokens(ctx: Context) {
  const useRanges = sortNodes([...ctx.tokens, ...ctx.comments]).map(
    (t) => t.range,
  );
  let range = useRanges.shift();
  for (let index = 0; index < ctx.sourceCode.template.length; index++) {
    while (range && range[1] <= index) {
      range = useRanges.shift();
    }
    if (range && range[0] <= index) {
      index = range[1] - 1;
      continue;
    }
    const c = ctx.sourceCode.template[index];
    if (!c.trim()) {
      continue;
    }
    if (isPunctuator(c)) {
      ctx.addToken("Punctuator", { start: index, end: index + 1 });
    } else {
      // unknown
      // It is may be a bug.
      ctx.addToken("Identifier", { start: index, end: index + 1 });
    }
  }
  sortNodes(ctx.comments);
  sortNodes(ctx.tokens);

  /**
   * Checks if the given char is punctuator
   */
  function isPunctuator(c: string) {
    return RE_NON_WORD_CHAR.test(c);
  }
}
