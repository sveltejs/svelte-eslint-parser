import type * as eslint from "eslint";
import type * as ESTree from "estree";
import type { TSESTree } from "@typescript-eslint/types";
import type { Scope as TSScope } from "@typescript-eslint/scope-manager";
import type { Context, ScriptsSourceCode } from "./index.js";
import type {
  Comment,
  SvelteEachBlock,
  SvelteIfBlock,
  SvelteName,
  SvelteNode,
  SvelteSnippetBlock,
  Token,
} from "../ast/index.js";
import type { ESLintExtendedProgram } from "../parser/index.js";
import { getWithLoc } from "../parser/converts/common.js";
import {
  addReference,
  getScopeFromNode,
  removeAllScopeAndVariableAndReference,
  removeIdentifierVariable,
  removeReference,
  removeScope,
} from "../scope/index.js";
import { getKeys, traverseNodes, getNodes } from "../traverse.js";
import { UniqueIdGenerator } from "./unique.js";
import { fixLocations } from "./fix-locations.js";

const RE_STARTS_WITH_LINE_TERMINATOR = /^[\n\r\u2028\u2029]/u;

/** A comment that the Svelte compiler found in the template. */
type TemplateComment = { type: string; start: number; end: number };

/** The comments of the template, by their start and by their end. */
type TemplateComments = {
  byStart: Map<number, TemplateComment>;
  byEnd: Map<number, TemplateComment>;
};

type TSAsExpression = {
  type: "TSAsExpression";
  expression: ESTree.Expression;
  typeAnnotation: TSParenthesizedType | TSESTree.TypeNode;
};

// TS ESLint v4 Node
type TSParenthesizedType = {
  type: "TSParenthesizedType";
  typeAnnotation: TSESTree.TypeNode;
};

export type ScriptLetCallback<E extends ESTree.Node> = (
  es: E,
  options: ScriptLetCallbackOption,
) => void;

export type ScriptLetCallbackOption = {
  getScope: (node: ESTree.Node) => eslint.Scope.Scope;
  registerNodeToScope: (node: any, scope: eslint.Scope.Scope) => void;
  scopeManager: eslint.Scope.ScopeManager;
  visitorKeys?: { [type: string]: string[] };
};
export type ScriptLetRestoreCallback = (
  node: ESTree.Node,
  tokens: Token[],
  comments: Comment[],
  options: ScriptLetRestoreCallbackOption,
) => void;
type ScriptLetRestoreCallbackOption = {
  getScope: (node: ESTree.Node) => eslint.Scope.Scope;
  registerNodeToScope: (node: any, scope: eslint.Scope.Scope) => void;
  /** Make `scopeManager.acquire(node)` return the scope, without changing `scope.block`. */
  addNodeToScope: (node: any, scope: eslint.Scope.Scope) => void;
  scopeManager: eslint.Scope.ScopeManager;
  visitorKeys?: { [type: string]: string[] };
  addPostProcess: (callback: () => void) => void;
};

/**
 * Get the end of a comment. For a line comment, include the line break after
 * it, so that the code added after the range is not commented out.
 */
function getCommentEnd(type: string, end: number, code: string): number {
  return type === "Line" && RE_STARTS_WITH_LINE_TERMINATOR.test(code[end] ?? "")
    ? end + 1
    : end;
}

/**
 * Get node range
 */
function getNodeRange(
  node:
    | ESTree.Node
    | {
        start: number;
        end: number;
        leadingComments?: Comment[];
        trailingComments?: Comment[];
      }
    | {
        range: [number, number];
        leadingComments?: Comment[];
        trailingComments?: Comment[];
      },
  code: string,
  templateComments: TemplateComments,
): [number, number] {
  const loc =
    "range" in node
      ? { start: node.range![0], end: node.range![1] }
      : getWithLoc(node);

  let start = loc.start;
  let end = loc.end;

  let openingParenCount = 0;
  let closingParenCount = 0;
  if (node.leadingComments) {
    const commentStart = getWithLoc(node.leadingComments[0]).start;
    if (commentStart < start) {
      start = commentStart;

      // Extract the number of parentheses before the node.
      let leadingEnd = loc.start;
      for (let index = node.leadingComments.length - 1; index >= 0; index--) {
        const comment = node.leadingComments[index];
        const loc = getWithLoc(comment);
        for (const c of code.slice(loc.end, leadingEnd).trim()) {
          if (c === "(") openingParenCount++;
        }
        leadingEnd = loc.start;
      }
    }
  }
  if (node.trailingComments) {
    const lastComment = node.trailingComments[node.trailingComments.length - 1];
    const commentEnd = getWithLoc(lastComment).end;
    if (end < commentEnd) {
      end = getCommentEnd(lastComment.type, commentEnd, code);

      // Extract the number of parentheses after the node.
      let trailingStart = loc.end;
      for (const comment of node.trailingComments) {
        const loc = getWithLoc(comment);
        for (const c of code.slice(trailingStart, loc.start).trim()) {
          if (c === ")") closingParenCount++;
        }
        trailingStart = loc.end;
      }
    }
  }

  // Svelte may not attach the comments around the expression to it
  // (sveltejs/svelte#19388). Skip names in a start tag, such as `bind:value`.
  if (code[loc.start - 1] !== "<" && code[loc.start - 1] !== ":") {
    for (let index = start - 1, parenCount = 0; index >= 0; index--) {
      if (code[index] === "(") {
        parenCount++;
      } else if (code[index].trim()) {
        const comment = templateComments.byEnd.get(index + 1);
        if (!comment) break;
        start = comment.start;
        index = start;
        openingParenCount += parenCount;
        parenCount = 0;
      }
    }
    for (let index = end, parenCount = 0; index < code.length; index++) {
      if (code[index] === ")") {
        parenCount++;
      } else if (code[index].trim()) {
        const comment = templateComments.byStart.get(index);
        if (!comment) break;
        end = getCommentEnd(comment.type, comment.end, code);
        index = end - 1;
        closingParenCount += parenCount;
        parenCount = 0;
      }
    }
  }

  // Adjust the range so that the parentheses match up.
  while (openingParenCount < closingParenCount) {
    let index = start - 1;
    while (index >= 0 && !code[index].trim()) index--;
    if (code[index] !== "(") break;
    start = index;
    openingParenCount++;
  }
  while (openingParenCount > closingParenCount) {
    let index = end;
    while (index < code.length && !code[index].trim()) index++;
    if (code[index] !== ")") break;
    end = index + 1;
    closingParenCount++;
  }

  return [start, end];
}

/** Checks whether the node is inside an `{#if}` block. */
function isInIfBlock(node: SvelteSnippetBlock): boolean {
  let parent: SvelteNode | null = node.parent;
  while (parent) {
    if (parent.type === "SvelteIfBlock") return true;
    parent = (parent as { parent?: SvelteNode | null }).parent ?? null;
  }
  return false;
}

type StatementNodeType = `${TSESTree.Statement["type"]}`;

type RestoreCallback = {
  start: number;
  end: number;
  nodeType: StatementNodeType;
  callback: ScriptLetRestoreCallback;
};

type TypeGenHelper = { generateUniqueId: (base: string) => string };

type ObjectShorthandProperty = ESTree.Property & {
  key: ESTree.Identifier;
  value: ESTree.Identifier;
};

export type ScriptLetBlockParam = {
  node: ESTree.Pattern | SvelteName;
  parent: SvelteNode;
  typing: string;
  callback: (node: ESTree.Pattern, options: ScriptLetCallbackOption) => void;
};
/**
 * A class that handles script fragments.
 * The script fragment AST node remaps and connects to the original directive AST node.
 */
export class ScriptLetContext {
  private readonly script: ScriptsSourceCode;

  private readonly ctx: Context;

  private readonly restoreCallbacks: RestoreCallback[] = [];

  private readonly programRestoreCallbacks: ScriptLetRestoreCallback[] = [];

  private readonly closeScopeCallbacks: (() => void)[] = [];

  private readonly unique = new UniqueIdGenerator();

  private currentScriptScopeKind: "render" | "snippet" = "render";

  private readonly templateComments: TemplateComments = {
    byStart: new Map(),
    byEnd: new Map(),
  };

  public constructor(ctx: Context) {
    this.script = ctx.sourceCode.scripts;
    this.ctx = ctx;
  }

  /** Set the comments that the Svelte compiler found in the template. */
  public setTemplateComments(comments: readonly TemplateComment[]): void {
    for (const comment of comments) {
      this.templateComments.byStart.set(comment.start, comment);
      this.templateComments.byEnd.set(comment.end, comment);
    }
  }

  /** Get the range of a node, with its comments and parentheses. */
  private getNodeRange(
    node: Parameters<typeof getNodeRange>[0],
  ): [number, number] {
    return getNodeRange(node, this.ctx.code, this.templateComments);
  }

  /**
   * Emit a statement that only feeds type checking, such as the write a binding
   * performs. It leaves no tokens, nodes, or references behind.
   */
  public addTypeOnlyStatement(
    code: string,
    nodeType: StatementNodeType = "ExpressionStatement",
  ): void {
    this.appendScriptWithoutOffset(
      code,
      this.currentScriptScopeKind,
      nodeType,
      (node, tokens, comments, result) => {
        tokens.length = 0;
        comments.length = 0;
        removeAllScopeAndVariableAndReference(node, result);
      },
    );
  }

  public addExpression<E extends ESTree.Expression>(
    expression: E | SvelteName,
    parent: SvelteNode,
    typing?: string | null,
    ...callbacks: ScriptLetCallback<E>[]
  ): ScriptLetCallback<E>[] {
    const range = this.getNodeRange(expression);
    return this.addExpressionFromRange(range, parent, typing, ...callbacks);
  }

  private addExpressionFromRange<E extends ESTree.Expression>(
    range: [number, number],
    parent: SvelteNode,
    typing?: string | null,
    ...callbacks: ScriptLetCallback<E>[]
  ): ScriptLetCallback<E>[] {
    const part = this.ctx.code.slice(...range);
    const isTS = typing && this.ctx.isTypeScript();
    this.appendScript(
      `(${part})${isTS ? `as (${typing})` : ""};`,
      range[0] - 1,
      this.currentScriptScopeKind,
      "ExpressionStatement",
      (st, tokens, comments, result) => {
        const exprSt = st as ESTree.ExpressionStatement;
        const tsAs: TSAsExpression | null = isTS
          ? (exprSt.expression as any)
          : null;
        const node: ESTree.Expression = tsAs?.expression || exprSt.expression;
        // Process for nodes
        for (const callback of callbacks) {
          callback(node as E, result);
        }

        tokens.shift(); // (
        tokens.pop(); // )
        tokens.pop(); // ;

        if (isTS) {
          for (const scope of extractTypeNodeScopes(
            tsAs!.typeAnnotation,
            result,
          )) {
            removeScope(result.scopeManager, scope);
          }
          removeTypeNodeReferences(tsAs!, result);
          this.remapNodes(
            [
              {
                offset: range[0] - 1,
                range,
                newNode: node,
              },
            ],
            tokens,
            comments,
            result.visitorKeys,
          );
        }

        (node as any).parent = parent;

        // Disconnect the tree structure.
        exprSt.expression = null as never;
      },
    );
    return callbacks;
  }

  public addObjectShorthandProperty(
    identifier: SvelteName,
    parent: SvelteNode,
    ...callbacks: ScriptLetCallback<ObjectShorthandProperty>[]
  ): void {
    const range = this.getNodeRange(identifier);
    const part = this.ctx.code.slice(...range);
    this.appendScript(
      `({${part}});`,
      range[0] - 2,
      this.currentScriptScopeKind,
      "ExpressionStatement",
      (st, tokens, _comments, result) => {
        const exprSt = st as ESTree.ExpressionStatement;
        const objectExpression: ESTree.ObjectExpression =
          exprSt.expression as ESTree.ObjectExpression;
        const node = objectExpression.properties[0] as ObjectShorthandProperty;
        // Process for nodes
        for (const callback of callbacks) {
          callback(node, result);
        }
        (node.key as any).parent = parent;
        (node.value as any).parent = parent;

        tokens.shift(); // (
        tokens.shift(); // {
        tokens.pop(); // }
        tokens.pop(); // )
        tokens.pop(); // ;

        // Disconnect the tree structure.
        exprSt.expression = null as never;
      },
    );
  }

  public addVariableDeclarator(
    declarator: ESTree.VariableDeclarator | ESTree.AssignmentExpression,
    parent: SvelteNode,
    ...callbacks: ScriptLetCallback<ESTree.VariableDeclarator>[]
  ): ScriptLetCallback<ESTree.VariableDeclarator>[] {
    const range =
      declarator.type === "VariableDeclarator"
        ? // Do not use the end of `init` or of the declarator.
          // `init` does not include wrapping parentheses, and the declarator end can include trailing comments.
          // Take everything up to the closing `}` of the tag.
          [this.getNodeRange(declarator.id)[0], parent.range[1] - 1]
        : this.getNodeRange(declarator);
    const part = this.ctx.code.slice(...range);
    this.appendScript(
      `const ${part};`,
      range[0] - 6,
      this.currentScriptScopeKind,
      "VariableDeclaration",
      (st, tokens, _comments, result) => {
        const decl = st as ESTree.VariableDeclaration;
        const node = decl.declarations[0];
        // Process for nodes
        for (const callback of callbacks) {
          callback(node, result);
        }

        const scope = result.getScope(decl);
        for (const variable of scope.variables) {
          for (const def of variable.defs) {
            if (def.parent === decl) {
              (def as any).parent = parent;
            }
          }
        }

        (node as any).parent = parent;

        tokens.shift(); // const
        tokens.pop(); // ;

        // Disconnect the tree structure.
        decl.declarations = [];
      },
    );
    return callbacks;
  }

  public addDeclaration<D extends ESTree.VariableDeclaration>(
    declaration: D,
    parent: SvelteNode,
    ...callbacks: ScriptLetCallback<D>[]
  ): ScriptLetCallback<D>[] {
    const range = this.getNodeRange(declaration);
    const part = this.ctx.code.slice(...range);
    this.appendScript(
      `${part};`,
      range[0],
      this.currentScriptScopeKind,
      "VariableDeclaration",
      (st, tokens, _comments, result) => {
        const node = st as D;
        for (const callback of callbacks) {
          callback(node, result);
        }

        (node as any).parent = parent;

        result.addPostProcess(() => {
          fixLocations(
            node,
            [],
            [],
            range[0] - node.range![0],
            result.visitorKeys,
            this.ctx,
          );
          const locs = this.ctx.getConvertLocation({
            start: range[0],
            end: range[1],
          });
          node.range = locs.range;
          node.loc = locs.loc;
        });

        tokens.pop(); // ;
      },
    );
    return callbacks;
  }

  public addGenericTypeAliasDeclaration(
    param: TSESTree.TSTypeParameter,
    callbackId: (id: TSESTree.Identifier, type: TSESTree.TypeNode) => void,
    callbackDefault: (type: TSESTree.TypeNode) => void,
  ): void {
    const ranges = getTypeParameterRanges(this.ctx.code, param);
    let scriptLet = `type ${this.ctx.code.slice(...ranges.idRange)}`;
    if (ranges.constraintRange) {
      scriptLet += ` =     ${this.ctx.code.slice(...ranges.constraintRange)};`;
      //           |extends|
    } else {
      scriptLet += " = unknown;";
    }

    this.appendScript(
      scriptLet,
      ranges.idRange[0] - 5,
      "generics",
      "TSTypeAliasDeclaration",
      (st, tokens, _comments, result) => {
        const decl = st as any as TSESTree.TSTypeAliasDeclaration;
        const id = decl.id;
        const typeAnnotation = decl.typeAnnotation;
        // Process for nodes
        callbackId(id, typeAnnotation);

        const scope = result.getScope(decl as any);
        for (const variable of scope.variables) {
          for (const def of variable.defs) {
            if (def.node === (decl as unknown)) {
              def.node = param as never;
            }
          }
        }

        (id as any).parent = param;
        (typeAnnotation as any).parent = param;

        tokens.shift(); // type
        if (ranges.constraintRange) {
          const eqToken = tokens[1];
          eqToken.type = "Keyword";
          eqToken.value = "extends";
          eqToken.range[0] = eqToken.range[0] - 1;
          eqToken.range[1] = eqToken.range[0] + 7;
          eqToken.loc = {
            start: this.ctx.getLocFromIndex(eqToken.range[0]),
            end: this.ctx.getLocFromIndex(eqToken.range[1]),
          };
          tokens.pop(); // ;
        } else {
          tokens.pop(); // ;
          tokens.pop(); // unknown
          tokens.pop(); // =
        }

        // Disconnect the tree structure.
        delete (decl as any).id;
        delete (decl as any).typeAnnotation;
        delete (decl as any).typeParameters;
      },
    );

    if (ranges.defaultRange) {
      const eqDefaultType = this.ctx.code.slice(
        ranges.constraintRange?.[1] ?? ranges.idRange[1],
        ranges.defaultRange[1],
      );
      const id = this.generateUniqueId(eqDefaultType);
      const scriptLet = `type ${id}${eqDefaultType};`;

      this.appendScript(
        scriptLet,
        ranges.defaultRange[0] - 5 - id.length - 1,
        "generics",
        "TSTypeAliasDeclaration",
        (st, tokens, _comments, result) => {
          const decl = st as any as TSESTree.TSTypeAliasDeclaration;
          const typeAnnotation = decl.typeAnnotation;
          // Process for nodes
          callbackDefault(typeAnnotation);

          const scope = result.getScope(decl as any);
          removeIdentifierVariable(decl.id, scope);

          (typeAnnotation as any).parent = param;

          tokens.shift(); // type
          tokens.shift(); // ${id}
          tokens.pop(); // ;

          // Disconnect the tree structure.
          delete (decl as any).id;
          delete (decl as any).typeAnnotation;
          delete (decl as any).typeParameters;
        },
      );
    }
  }

  public nestIfBlock(
    expression: ESTree.Expression,
    ifBlock: SvelteIfBlock,
    callback: ScriptLetCallback<ESTree.Expression>,
  ): { beginElse: () => void } {
    const range = this.getNodeRange(expression);
    const part = this.ctx.code.slice(...range);
    const restore = this.appendScript(
      `if(${part}){`,
      range[0] - 3,
      this.currentScriptScopeKind,
      "IfStatement",
      (st, tokens, _comments, result) => {
        const ifSt = st as ESTree.IfStatement;
        const node = ifSt.test;
        const scope = result.getScope(ifSt.consequent);

        // Process for nodes
        callback(node, result);
        (node as any).parent = ifBlock;

        // Process for scope
        result.registerNodeToScope(ifBlock, scope);

        tokens.shift(); // if
        tokens.shift(); // (
        if (ifSt.alternate) {
          tokens.pop(); // else
        }
        tokens.pop(); // }
        tokens.pop(); // {
        tokens.pop(); // )

        // Disconnect the tree structure.
        ifSt.test = null as never;
        ifSt.consequent = null as never;
        ifSt.alternate = null;
      },
    );
    this.pushScope(restore, "}", this.currentScriptScopeKind);
    return {
      beginElse: () => {
        this.closeScope();
        this.script.addLet("else ", this.currentScriptScopeKind);
        // Keep the IfStatement's restore range open until its alternate ends.
        this.pushScope(restore, "", this.currentScriptScopeKind);
      },
    };
  }

  public nestEachBlock(
    expression: ESTree.Expression,
    context: ESTree.Pattern | null,
    indexRange: { start: number; end: number } | null,
    eachBlock: SvelteEachBlock,
    callback: (
      expr: ESTree.Expression,
      ctx: ESTree.Pattern | null,
      index: ESTree.Identifier | null,
    ) => void,
  ): void {
    // TypeScript drops the narrowing of a property path such as `item.list`,
    // or of a reassigned variable, inside a callback, but keeps it inside an
    // immediately invoked function. So for TypeScript, the body runs in a
    // function invoked with an element, which also types the context and
    // index. The `&&` tells TypeScript the body may not run, so assignments in
    // the body do not narrow the code after the block.
    const isTS = this.ctx.isTypeScript();
    const exprRange = this.getNodeRange(expression);
    const exprText = this.ctx.code.slice(...exprRange);
    const ctxRange = context && this.getNodeRange(context);
    // Wrap the expression in parentheses, so that a sequence expression such
    // as `(a, b)` is passed as one argument.
    let source = "Array.from((";
    const exprOffset = source.length;
    source += `${exprText}))${isTS ? "&&" : ".forEach"}(${this.getAsyncPrefix()}(`;
    const ctxOffset = source.length;
    if (ctxRange) {
      source += this.ctx.code.slice(...ctxRange);
    } else {
      source += "__$ctx__";
    }
    let idxOffset: number | null = null;
    if (indexRange) {
      source += ",";
      idxOffset = source.length;
      source += this.ctx.code.slice(indexRange.start, indexRange.end);
    }
    source += ")=>{";
    const restore = this.appendScript(
      source,
      exprRange[0] - exprOffset,
      this.currentScriptScopeKind,
      "ExpressionStatement",
      (st, tokens, comments, result) => {
        const expSt = st as ESTree.ExpressionStatement;
        let callArrayFrom: ESTree.CallExpression,
          fn: ESTree.ArrowFunctionExpression;
        if (isTS) {
          const logical = expSt.expression as ESTree.LogicalExpression;
          callArrayFrom = logical.left as ESTree.CallExpression;
          const invoke = logical.right as ESTree.CallExpression;
          fn = invoke.callee as ESTree.ArrowFunctionExpression;
          // The arguments only type the parameters.
          for (const arg of invoke.arguments) {
            removeAllScopeAndVariableAndReference(arg, result);
          }
        } else {
          const call = expSt.expression as ESTree.CallExpression;
          callArrayFrom = (call.callee as ESTree.MemberExpression)
            .object as ESTree.CallExpression;
          fn = call.arguments[0] as ESTree.ArrowFunctionExpression;
        }
        const expr = callArrayFrom.arguments[0] as ESTree.Expression;
        const ctx = fn.params[0];
        const idx = (fn.params[1] ?? null) as ESTree.Identifier | null;
        const scope = result.getScope(fn.body);

        // Process for nodes
        callback(expr, context ? ctx : null, idx);

        // Process for scope
        result.registerNodeToScope(eachBlock, scope);
        for (const v of scope.variables) {
          for (const def of v.defs) {
            if (def.node === fn) {
              def.node = eachBlock as never;
            }
          }
        }
        if (!context) {
          // remove `__$ctx__` variable
          removeIdentifierVariable(ctx, scope);
        }
        // remove Array reference
        const arrayId = (callArrayFrom.callee as ESTree.MemberExpression)
          .object;
        const ref = scope.upper!.references.find(
          (r) => r.identifier === arrayId,
        );
        if (ref) {
          removeReference(ref, scope.upper!);
        }

        (expr as any).parent = eachBlock;
        (ctx as any).parent = eachBlock;
        if (idx) {
          (idx as any).parent = eachBlock;
        }

        tokens.shift(); // Array
        tokens.shift(); // .
        tokens.shift(); // from
        tokens.shift(); // (
        tokens.shift(); // (

        const map: {
          offset: number;
          range: [number, number];
          newNode: ESTree.Expression | ESTree.Pattern;
        }[] = [
          {
            offset: exprOffset,
            range: exprRange,
            newNode: expr,
          },
        ];
        if (ctxRange) {
          map.push({
            offset: ctxOffset,
            range: ctxRange,
            newNode: ctx,
          });
        }
        if (indexRange) {
          map.push({
            offset: idxOffset!,
            range: [indexRange.start, indexRange.end],
            newNode: idx!,
          });
        }
        if (isTS) {
          // Drop the comments of the typing arguments, which come after the
          // opening text.
          const openEnd = exprRange[0] - exprOffset + source.length;
          for (let index = comments.length - 1; index >= 0; index--) {
            if (openEnd <= comments[index].range[0]) {
              comments.splice(index, 1);
            }
          }
        }
        // This also drops the tokens after the last node.
        this.remapNodes(map, tokens, comments, result.visitorKeys);

        // Disconnect the tree structure.
        expSt.expression = null as never;
      },
    );
    this.pushScope(
      restore,
      isTS
        ? // The element comes from what `Array.from` returns, as with
          // `forEach`. Indexing would add `undefined` under
          // `noUncheckedIndexedAccess`, and `!` would remove `null`.
          `})((<A extends readonly unknown[]>(array: A): A[number] => null!)(Array.from((${exprText})))${indexRange ? ",0" : ""});`
        : "});",
      this.currentScriptScopeKind,
    );
  }

  /**
   * Add the key expression of an each block.
   * Call it inside the scope opened by `nestEachBlock()`.
   */
  public addEachBlockKey(
    key: ESTree.Expression,
    eachBlock: SvelteEachBlock,
    callback: (key: ESTree.Expression) => void,
  ): void {
    this.addExpression(key, eachBlock, null, (node, result) => {
      callback(node);

      // The key sees the item and the index, but not the declarations of the body,
      // such as `{@const}`. Resolve such references in the upper scopes.
      // `node` may be a function, which has its own scope. So get the each scope
      // from the parent of `node`, which is the virtual `ExpressionStatement`.
      const eachScope = result.getScope((node as any).parent);
      const [start, end] = node.range!;
      for (const variable of eachScope.variables) {
        if (variable.defs.some((def) => def.type === "Parameter")) continue;
        const keyReferences = variable.references.filter(
          (r) =>
            start <= r.identifier.range![0] && r.identifier.range![1] <= end,
        );
        for (const reference of keyReferences) {
          variable.references.splice(variable.references.indexOf(reference), 1);
          reference.resolved = null;
          addReference(eachScope.through, reference);
          for (let scope = eachScope.upper; scope; scope = scope.upper) {
            const upperVariable = scope.set.get(variable.name);
            if (upperVariable && canResolve(reference, upperVariable)) {
              reference.resolved = upperVariable;
              addReference(upperVariable.references, reference);
              break;
            }
            addReference(scope.through, reference);
          }
        }
      }
    });
  }

  public nestSnippetBlock(
    id: ESTree.Identifier,
    closeParentIndex: number,
    snippetBlock: SvelteSnippetBlock,
    // If set to null, `currentScriptScopeKind` will be used.
    kind: "snippet" | null,
    paramTypes: { param: ESTree.Pattern; type: string }[] | null,
    callback: (id: ESTree.Identifier, params: ESTree.Pattern[]) => void,
  ): void {
    const scopeKind = kind || this.currentScriptScopeKind;
    const idRange = this.getNodeRange(id);
    // Type annotations are spliced in after the parameters they type. Each one
    // shifts what follows it, so record where it lands in the virtual code.
    const insertions: { start: number; end: number }[] = [];
    let part = "";
    let cursor = idRange[0];
    for (const { param, type } of paramTypes ?? []) {
      const paramEnd = getWithLoc(param).end;
      part += this.ctx.code.slice(cursor, paramEnd);
      const annotation = `: (${type})`;
      const start = paramEnd + (part.length - (paramEnd - idRange[0]));
      insertions.push({ start, end: start + annotation.length });
      part += annotation;
      cursor = paramEnd;
    }
    part += this.ctx.code.slice(cursor, closeParentIndex + 1);
    // Type snippet calls as svelte2tsx does, not as `void`. Call a `Snippet`
    // instead of using `ReturnType`, which a user type can shadow.
    const isTypeScript = this.ctx.isTypeScript();
    const closeToken = isTypeScript
      ? "return (null as unknown as import('svelte').Snippet)();}"
      : "}";
    const asyncPrefix = this.getAsyncPrefix();
    // TypeScript drops the narrowing of an enclosing `{#if}` inside a hoisted
    // function declaration, but keeps it inside a function expression. So use
    // `const name = function (...) {...}` there, as svelte2tsx does. The name is
    // blanked out before the parameters to keep their offsets.
    const useExpression = isTypeScript && isInIfBlock(snippetBlock);
    const prefix = useExpression
      ? `const ${id.name}=function `
      : `${asyncPrefix}function `;
    if (useExpression) {
      part = " ".repeat(id.name.length) + part.slice(id.name.length);
    }
    const restore = this.appendScript(
      `${prefix}${part}{`,
      idRange[0] - prefix.length,
      scopeKind,
      useExpression ? "VariableDeclaration" : "FunctionDeclaration",
      (st, tokens, comments, result) => {
        const fnDecl = useExpression
          ? this.restoreSnippetDeclaration(
              st as ESTree.VariableDeclaration,
              idRange[0],
              tokens,
              result,
            )
          : (st as ESTree.FunctionDeclaration);
        const idNode = fnDecl.id;
        const params = [...fnDecl.params];
        const scope = result.getScope(fnDecl);

        // This must run before `removeSnippetParamTypes` shifts the tokens.
        if (isTypeScript) {
          const returnStatement = fnDecl.body.body.pop()!;
          removeAllScopeAndVariableAndReference(returnStatement, result);
          const start = tokens.findIndex(
            (t) => returnStatement.range![0] <= t.range[0],
          );
          const end = tokens.findIndex(
            (t) => returnStatement.range![1] <= t.range[0],
          );
          tokens.splice(start, end - start);
        }

        if (insertions.length) {
          this.removeSnippetParamTypes(
            params,
            insertions,
            tokens,
            comments,
            result,
          );
        }

        // Process for nodes
        callback(idNode, params);
        (idNode as any).parent = snippetBlock;
        for (const param of params) {
          (param as any).parent = snippetBlock;
        }

        // Process for scope
        result.registerNodeToScope(snippetBlock, scope);

        if (asyncPrefix) {
          tokens.shift(); // async
        }
        tokens.shift(); // function
        tokens.pop(); // {
        tokens.pop(); // }

        // Disconnect the tree structure.
        fnDecl.id = null as never;
        fnDecl.params = [];
      },
    );
    this.pushScope(
      restore,
      useExpression ? `${closeToken};` : closeToken,
      scopeKind,
    );
  }

  /**
   * Turn `const name = function (...) {...};` emitted by `nestSnippetBlock`
   * into what `function name(...) {...}` gives: nodes, tokens and scopes.
   */
  private restoreSnippetDeclaration(
    declaration: ESTree.VariableDeclaration,
    idStart: number,
    tokens: Token[],
    result: ScriptLetRestoreCallbackOption,
  ): ESTree.FunctionDeclaration {
    const declarator = declaration.declarations[0];
    const id = declarator.id as ESTree.Identifier;
    const fnDecl = declarator.init as unknown as ESTree.FunctionDeclaration;
    const idToken = tokens[1];

    const scope = result.getScope(fnDecl).upper!;
    const variable = scope.set.get(id.name)!;
    // Remove the reference of the initialization. `removeReference()` would
    // also remove the variable.
    for (const references of [scope.references, variable.references]) {
      const index = references.findIndex((r) => r.identifier === id);
      if (index >= 0) references.splice(index, 1);
    }
    for (const def of variable.defs) {
      if (def.node === declarator) {
        def.type = "FunctionName";
        def.node = fnDecl;
        def.parent = null;
      }
    }

    fnDecl.type = "FunctionDeclaration";
    fnDecl.id = id;
    for (const target of [id, idToken]) {
      const locs = this.ctx.getConvertLocation({
        start: idStart,
        end: idStart + id.name.length,
      });
      target.range = locs.range;
      target.loc = locs.loc;
    }

    // `const name = function` -> `function name`
    tokens.splice(0, 4, tokens[3], idToken);
    tokens.pop(); // ;

    // Disconnect the tree structure.
    declaration.declarations = [];
    return fnDecl;
  }

  /**
   * Strip the annotations spliced in by `nestSnippetBlock` and shift everything
   * after each one back to its original source location.
   */
  private removeSnippetParamTypes(
    params: ESTree.Pattern[],
    insertions: { start: number; end: number }[],
    tokens: Token[],
    comments: Comment[],
    result: ScriptLetRestoreCallbackOption,
  ) {
    function shiftAt(position: number) {
      let shift = 0;
      for (const insertion of insertions) {
        if (insertion.end <= position) {
          shift += insertion.end - insertion.start;
        }
      }
      return shift;
    }

    for (const param of params) {
      const typeAnnotation = (param as { typeAnnotation?: ESTree.Node })
        .typeAnnotation;
      if (
        typeAnnotation &&
        insertions.some(({ start }) => start === typeAnnotation.range![0])
      ) {
        delete (param as { typeAnnotation?: ESTree.Node }).typeAnnotation;
        param.range![1] = typeAnnotation.range![0];
        param.loc = this.ctx.getConvertLocation({
          start: param.range![0],
          end: param.range![1],
        }).loc;
        removeAllScopeAndVariableAndReference(typeAnnotation, result);
      }
      fixLocations(
        param,
        [],
        [],
        -shiftAt(param.range![0]),
        result.visitorKeys,
        this.ctx,
      );
    }

    const ctx = this.ctx;

    function relocate(target: Token | Comment) {
      const shift = shiftAt(target.range[0]);
      const locs = ctx.getConvertLocation({
        start: target.range[0] - shift,
        end: target.range[1] - shift,
      });
      target.range = locs.range;
      target.loc = locs.loc;
    }

    for (let index = tokens.length - 1; index >= 0; index--) {
      const token = tokens[index];
      if (
        insertions.some(
          ({ start, end }) => start <= token.range[0] && token.range[1] <= end,
        )
      ) {
        tokens.splice(index, 1);
      } else {
        relocate(token);
      }
    }
    comments.forEach(relocate);
  }

  /**
   * Emit a type-only statement that infers a generic component's props from the
   * given attribute entries, and return the name it binds. The statement only
   * feeds types, so it leaves no tokens, nodes, or references behind.
   */
  public addGenericPropsInference(
    componentName: string,
    method: string,
    entries: string[],
  ): string {
    const id = this.generateUniqueId("genericProps");
    // Reading the method through `infer` keeps it generic, and a component
    // without it gets a stand-in returning `any` instead of a type error.
    const callee = `(${componentName} as any as { m: typeof ${componentName} extends { ${method}: infer M } ? M : (props: unknown) => any }).m`;
    this.appendScriptWithoutOffset(
      `const ${id} = ${callee}({${entries.join(",")}});`,
      this.currentScriptScopeKind,
      "VariableDeclaration",
      (node, tokens, comments, result) => {
        tokens.length = 0;
        comments.length = 0;
        removeAllScopeAndVariableAndReference(node, result);
      },
    );
    return id;
  }

  public nestBlock(
    block: SvelteNode,
    params?:
      | ScriptLetBlockParam[]
      | ((helper: TypeGenHelper | null) => {
          param: ScriptLetBlockParam;
          preparationScript?: { script: string; nodeType: StatementNodeType }[];
        }),
    /** The nodes that are converted before the block, in the outer scope. */
    outerNodes: SvelteNode[] = [],
  ): void {
    let resolvedParams;
    if (typeof params === "function") {
      if (this.ctx.isTypeScript()) {
        const generatedTypes = params({
          generateUniqueId: (base) => this.generateUniqueId(base),
        });
        resolvedParams = [generatedTypes.param];
        if (generatedTypes.preparationScript) {
          for (const preparationScript of generatedTypes.preparationScript) {
            this.appendScriptWithoutOffset(
              preparationScript.script,
              this.currentScriptScopeKind,
              preparationScript.nodeType,
              (node, tokens, comments, result) => {
                tokens.length = 0;
                comments.length = 0;
                removeAllScopeAndVariableAndReference(node, result);
              },
            );
          }
        }
      } else {
        const generatedTypes = params(null);
        resolvedParams = [generatedTypes.param];
      }
    } else {
      resolvedParams = params;
    }
    if (!resolvedParams || resolvedParams.length === 0) {
      const restore = this.appendScript(
        `{`,
        block.range[0],
        this.currentScriptScopeKind,
        "BlockStatement",
        (st, tokens, _comments, result) => {
          const blockSt = st as ESTree.BlockStatement;

          // Process for scope
          const scope = result.getScope(blockSt);
          result.registerNodeToScope(block, scope);
          for (const node of outerNodes) {
            result.addNodeToScope(node, scope.upper!);
          }

          tokens.length = 0; // clear tokens

          // Disconnect the tree structure.
          blockSt.body = null as never;
        },
      );
      this.pushScope(restore, "}", this.currentScriptScopeKind);
    } else {
      const sortedParams = Array.from(resolvedParams, (d) => {
        return {
          ...d,
          range: this.getNodeRange(d.node),
        };
      }).sort((a, b) => {
        const [pA] = a.range;
        const [pB] = b.range;
        return pA - pB;
      });

      const maps: {
        index: number;
        offset: number;
        range: readonly [number, number];
      }[] = [];

      let source = "";
      for (let index = 0; index < sortedParams.length; index++) {
        const param = sortedParams[index];
        const range = param.range;
        if (source) {
          source += ",";
        }
        const offset = source.length + 1; /* ( */
        source += this.ctx.code.slice(...range);
        maps.push({
          index: maps.length,
          offset,
          range,
        });
        if (this.ctx.isTypeScript()) {
          source += `: (${param.typing})`;
        }
      }
      const asyncPrefix = this.getAsyncPrefix();
      const restore = this.appendScript(
        `${asyncPrefix}(${source})=>{`,
        maps[0].range[0] - asyncPrefix.length - 1,
        this.currentScriptScopeKind,
        "ExpressionStatement",
        (st, tokens, comments, result) => {
          const exprSt = st as ESTree.ExpressionStatement;
          const fn = exprSt.expression as ESTree.ArrowFunctionExpression;
          const scope = result.getScope(fn.body);

          // Process for nodes
          for (let index = 0; index < fn.params.length; index++) {
            const p = fn.params[index];
            sortedParams[index].callback(p, result);
            if (this.ctx.isTypeScript()) {
              const typeAnnotation = (p as any).typeAnnotation;
              delete (p as any).typeAnnotation;

              p.range![1] = typeAnnotation.range[0];
              p.loc!.end = {
                line: typeAnnotation.loc.start.line,
                column: typeAnnotation.loc.start.column,
              };

              removeAllScopeAndVariableAndReference(typeAnnotation, result);
            }
            (p as any).parent = sortedParams[index].parent;
          }

          // Process for scope
          result.registerNodeToScope(block, scope);
          for (const node of outerNodes) {
            result.addNodeToScope(node, scope.upper!);
          }
          for (const v of scope.variables) {
            for (const def of v.defs) {
              if (def.node === fn) {
                def.node = block as never;
              }
            }
          }

          if (asyncPrefix) {
            tokens.shift(); // async
          }
          tokens.shift(); // (
          tokens.pop(); // )
          tokens.pop(); // =>
          tokens.pop(); // {
          tokens.pop(); // }
          tokens.pop(); // ;

          this.remapNodes(
            maps.map((m) => {
              return {
                offset: m.offset,
                range: m.range,
                newNode: fn.params[m.index],
              };
            }),
            tokens,
            comments,
            result.visitorKeys,
          );

          // Disconnect the tree structure.
          exprSt.expression = null as never;
        },
      );
      this.pushScope(restore, "};", this.currentScriptScopeKind);
    }
  }

  public closeScope(): void {
    this.closeScopeCallbacks.pop()!();
  }

  public addProgramRestore(callback: ScriptLetRestoreCallback): void {
    this.programRestoreCallbacks.push(callback);
  }

  private appendScript(
    text: string,
    offset: number,
    kind: "generics" | "snippet" | "render",
    nodeType: StatementNodeType,
    callback: (
      node: ESTree.Node,
      tokens: Token[],
      comments: Comment[],
      options: ScriptLetRestoreCallbackOption,
    ) => void,
  ) {
    const resultCallback = this.appendScriptWithoutOffset(
      text,
      kind,
      nodeType,
      (node, tokens, comments, result) => {
        fixLocations(
          node,
          tokens,
          comments,
          offset - resultCallback.start,
          result.visitorKeys,
          this.ctx,
        );
        callback(node, tokens, comments, result);
      },
    );
    return resultCallback;
  }

  private appendScriptWithoutOffset(
    text: string,
    kind: "generics" | "snippet" | "render",
    nodeType: StatementNodeType,
    callback: (
      node: ESTree.Node,
      tokens: Token[],
      comments: Comment[],
      options: ScriptLetRestoreCallbackOption,
    ) => void,
  ) {
    const { start: startOffset, end: endOffset } = this.script.addLet(
      text,
      kind,
    );

    const restoreCallback: RestoreCallback = {
      start: startOffset,
      end: endOffset,
      nodeType,
      callback,
    };
    this.restoreCallbacks.push(restoreCallback);
    return restoreCallback;
  }

  private pushScope(
    restoreCallback: RestoreCallback,
    closeToken: string,
    kind: "snippet" | "render",
  ) {
    const upper = this.currentScriptScopeKind;
    this.currentScriptScopeKind = kind;
    this.closeScopeCallbacks.push(() => {
      this.script.addLet(closeToken, kind);
      this.currentScriptScopeKind = upper;
      restoreCallback.end = this.script.getCurrentVirtualCodeLength();
    });
  }

  /**
   * Restore AST nodes
   */
  public restore(result: ESLintExtendedProgram): void {
    const nodeToScope = getNodeToScope(result.scopeManager!);
    const postprocessList: (() => void)[] = [];

    const callbackOption: ScriptLetRestoreCallbackOption = {
      getScope,
      registerNodeToScope,
      addNodeToScope,
      scopeManager: result.scopeManager!,
      visitorKeys: result.visitorKeys,
      addPostProcess: (cb) => postprocessList.push(cb),
    };

    this.restoreNodes(result, callbackOption);
    this.restoreProgram(result, callbackOption);
    postprocessList.forEach((p) => p());

    // Helpers
    /** Get scope */
    function getScope(node: ESTree.Node) {
      return getScopeFromNode(result.scopeManager!, node);
    }

    /** Register node to scope */
    function registerNodeToScope(node: any, scope: eslint.Scope.Scope): void {
      // If we replace the `scope.block` at this time,
      // the scope restore calculation will not work, so we will replace the `scope.block` later.
      postprocessList.push(() => {
        const beforeBlock = scope.block;
        scope.block = node;

        for (const variable of [
          ...scope.variables,
          ...(scope.upper?.variables ?? []),
        ]) {
          for (const def of variable.defs) {
            if (def.node === beforeBlock) {
              def.node = node;
            }
          }
        }
      });

      addNodeToScope(node, scope);
    }

    /** Add node to scope, without changing `scope.block` */
    function addNodeToScope(node: any, scope: eslint.Scope.Scope): void {
      const scopes = nodeToScope.get(node);
      if (scopes) {
        // Restore callbacks run from the inner scope to the outer scope, but
        // `scopeManager.acquire()` expects the outer scope first.
        const innerIndex = scopes.findIndex((s) => isUpperScope(scope, s));
        if (innerIndex >= 0) {
          scopes.splice(innerIndex, 0, scope);
        } else {
          scopes.push(scope);
        }
      } else {
        nodeToScope.set(node, [scope]);
      }
    }

    /** Check if `upper` is an upper scope of `scope`. */
    function isUpperScope(
      upper: eslint.Scope.Scope,
      scope: eslint.Scope.Scope,
    ): boolean {
      for (let s = scope.upper; s; s = s.upper) {
        if (s === upper) return true;
      }
      return false;
    }
  }

  /**
   * Restore AST nodes
   */
  private restoreNodes(
    result: ESLintExtendedProgram,
    callbackOption: ScriptLetRestoreCallbackOption,
  ): void {
    let orderedRestoreCallback = this.restoreCallbacks.shift();
    if (!orderedRestoreCallback) {
      return;
    }
    const separateIndexes = this.script.separateIndexes;
    const tokens = result.ast.tokens;
    const processedTokens = [];
    const comments = result.ast.comments;
    const processedComments = [];

    let tok;
    while ((tok = tokens.shift())) {
      if (separateIndexes.includes(tok.range[0]) && tok.value === ";") {
        break;
      }
      if (orderedRestoreCallback.start <= tok.range[0]) {
        tokens.unshift(tok);
        break;
      }
      processedTokens.push(tok);
    }
    while ((tok = comments.shift())) {
      if (orderedRestoreCallback.start <= tok.range[0]) {
        comments.unshift(tok);
        break;
      }
      processedComments.push(tok);
    }

    const targetNodes = new Map<ESTree.Node, RestoreCallback>();
    const removeStatements: ESTree.Statement[] = [];

    traverseNodes(result.ast, {
      visitorKeys: result.visitorKeys,
      enterNode: (node) => {
        while (node.range && separateIndexes.includes(node.range[1] - 1)) {
          node.range[1]--;
          node.loc!.end.column--;
        }
        if (node.loc!.end.column < 0) {
          node.loc!.end = this.ctx.getLocFromIndex(node.range![1]);
        }
        if (
          (node as any).parent === result.ast &&
          separateIndexes[0] <= node.range![0]
        ) {
          removeStatements.push(node as any);
        }
        if (!orderedRestoreCallback) {
          return;
        }
        if (
          orderedRestoreCallback.nodeType === node.type &&
          orderedRestoreCallback.start <= node.range![0] &&
          node.range![1] <= orderedRestoreCallback.end
        ) {
          targetNodes.set(node, orderedRestoreCallback);
          orderedRestoreCallback = this.restoreCallbacks.shift();
        }
        //
      },
      leaveNode(node) {
        const restoreCallback = targetNodes.get(node);
        if (!restoreCallback) {
          return;
        }
        const startIndex = {
          token: tokens.findIndex((t) => restoreCallback.start <= t.range[0]),
          comment: comments.findIndex(
            (t) => restoreCallback.start <= t.range[0],
          ),
        };
        if (startIndex.comment === -1) {
          startIndex.comment = comments.length;
        }
        const endIndex = {
          token: tokens.findIndex(
            (t) => restoreCallback.end < t.range[1],
            startIndex.token,
          ),
          comment: comments.findIndex(
            (t) => restoreCallback.end < t.range[1],
            startIndex.comment,
          ),
        };
        if (endIndex.token === -1) {
          endIndex.token = tokens.length;
        }
        if (endIndex.comment === -1) {
          endIndex.comment = comments.length;
        }
        const targetTokens = tokens.splice(
          startIndex.token,
          endIndex.token - startIndex.token,
        );
        const targetComments = comments.splice(
          startIndex.comment,
          endIndex.comment - startIndex.comment,
        );
        restoreCallback.callback(
          node,
          targetTokens,
          targetComments,
          callbackOption,
        );

        processedTokens.push(...targetTokens);
        processedComments.push(...targetComments);
      },
    });
    for (const st of removeStatements) {
      const index = result.ast.body.indexOf(st);
      result.ast.body.splice(index, 1);
    }

    result.ast.tokens = processedTokens;
    result.ast.comments = processedComments;
  }

  /**
   * Restore program node
   */
  private restoreProgram(
    result: ESLintExtendedProgram,
    callbackOption: ScriptLetRestoreCallbackOption,
  ): void {
    for (const callback of this.programRestoreCallbacks) {
      callback(
        result.ast,
        result.ast.tokens,
        result.ast.comments,
        callbackOption,
      );
    }
  }

  private remapNodes(
    maps: {
      offset: number;
      range: readonly [number, number];
      newNode: ESTree.Node;
    }[],
    tokens: Token[],
    comments: Comment[],
    visitorKeys?: { [type: string]: string[] },
  ) {
    const targetMaps = [...maps];
    const first = targetMaps.shift()!;
    let tokenIndex = 0;
    for (; tokenIndex < tokens.length; tokenIndex++) {
      const token = tokens[tokenIndex];
      if (first.range[1] <= token.range[0]) {
        break;
      }
    }

    for (const map of targetMaps) {
      const startOffset = map.offset - first.offset + first.range[0];
      const endOffset = startOffset + (map.range[1] - map.range[0]);

      let removeCount = 0;
      let target = tokens[tokenIndex];
      while (target && target.range[1] <= startOffset) {
        removeCount++;
        target = tokens[tokenIndex + removeCount];
      }
      if (removeCount) {
        tokens.splice(tokenIndex, removeCount);
      }

      const bufferTokens: Token[] = [];
      for (; tokenIndex < tokens.length; tokenIndex++) {
        const token = tokens[tokenIndex];
        if (endOffset <= token.range[0]) {
          break;
        }
        bufferTokens.push(token);
      }
      fixLocations(
        map.newNode,
        bufferTokens,
        comments.filter(
          (t) => startOffset <= t.range[0] && t.range[1] <= endOffset,
        ),
        map.range[0] - startOffset,
        visitorKeys,
        this.ctx,
      );
    }
    tokens.splice(tokenIndex);
  }

  /**
   * Get the prefix that makes a generated wrapper function async.
   * With Svelte's `experimental.async`, the template can use `await` inside
   * blocks such as `{#each}` and `{#snippet}`. A JavaScript parser accepts
   * `await` there only if the wrapper is async. The TypeScript parser accepts
   * it anyway, and an async snippet function would change the snippet's type,
   * so TypeScript gets no prefix. Before ES2017 there are no async functions,
   * and `await` cannot be used anyway, so those versions get no prefix either.
   */
  private getAsyncPrefix(): string {
    if (this.ctx.isTypeScript()) {
      return "";
    }
    const ecmaVersion = this.ctx.parserOptions.ecmaVersion;
    if (
      typeof ecmaVersion === "number" &&
      (ecmaVersion < 8 || (ecmaVersion >= 2015 && ecmaVersion < 2017))
    ) {
      return "";
    }
    return "async ";
  }

  public generateUniqueId(base: string): string {
    return this.unique.generate(
      base,
      this.ctx.code,
      this.script.getCurrentVirtualCode(),
    );
  }
}

function getTypeParameterRanges(code: string, param: TSESTree.TSTypeParameter) {
  // Start at the name: a modifier such as `const` is not valid in a type alias.
  const idRange: [number, number] = [
    param.name.range[0],
    param.constraint || param.default ? param.name.range[1] : param.range[1],
  ];
  let constraintRange: [number, number] | null = null;
  let defaultRange: [number, number] | null = null;
  if (param.constraint) {
    constraintRange = [
      param.constraint.range[0],
      param.default ? param.constraint.range[1] : param.range[1],
    ];
    const index = getTokenIndex(
      code,
      (code, index) => code.startsWith("extends", index),
      idRange[1],
      param.constraint.range[0],
    );
    if (index != null) {
      idRange[1] = index;
      constraintRange[0] = index + 7;
    }
  }
  if (param.default) {
    defaultRange = [param.default.range[0], param.range[1]];
    const index = getTokenIndex(
      code,
      (code, index) => code[index] === "=",
      constraintRange?.[1] ?? idRange[1],
      param.default.range[0],
    );
    if (index != null) {
      (constraintRange ?? idRange)[1] = index;
      defaultRange[0] = index + 1;
    }
  }
  return { idRange, constraintRange, defaultRange };
}

function getTokenIndex(
  code: string,
  targetToken: (code: string, index: number) => boolean,
  start: number,
  end: number,
) {
  let index = start;
  while (index < end) {
    if (targetToken(code, index)) {
      return index;
    }
    if (code.startsWith("//", index)) {
      const lfIndex = code.indexOf("\n", index);
      if (lfIndex >= 0) {
        index = lfIndex + 1;
        continue;
      }
      return null;
    }
    if (code.startsWith("/*", index)) {
      const endIndex = code.indexOf("*/", index);
      if (endIndex >= 0) {
        index = endIndex + 2;
        continue;
      }
      return null;
    }
    index++;
  }
  return null;
}

/**
 * Checks whether the given reference can resolve to the given variable.
 * With typescript-eslint, a value reference only resolves to a value variable,
 * and a type reference only resolves to a type variable.
 */
function canResolve(
  reference: eslint.Scope.Reference,
  variable: eslint.Scope.Variable,
): boolean {
  const ref = reference as Partial<
    Pick<TSScope["references"][number], "isValueReference" | "isTypeReference">
  >;
  const v = variable as Partial<
    Pick<TSScope["variables"][number], "isValueVariable" | "isTypeVariable">
  >;
  if (ref.isValueReference && v.isValueVariable === false) return false;
  if (ref.isTypeReference && v.isTypeVariable === false) return false;
  return true;
}

/** Get the node to scope map from given scope manager  */
function getNodeToScope(
  scopeManager: eslint.Scope.ScopeManager,
): WeakMap<ESTree.Node, eslint.Scope.Scope[]> {
  if ("__nodeToScope" in scopeManager) {
    return (scopeManager as any).__nodeToScope;
  }

  // transform scopeManager
  const nodeToScope = new WeakMap<ESTree.Node, eslint.Scope.Scope[]>();
  for (const scope of scopeManager.scopes) {
    const scopes = nodeToScope.get(scope.block);
    if (scopes) {
      scopes.push(scope);
    } else {
      nodeToScope.set(scope.block, [scope]);
    }
  }
  scopeManager.acquire = function (node, inner) {
    /**
     * predicate
     */
    function predicate(testScope: eslint.Scope.Scope) {
      if (testScope.type === "function" && testScope.functionExpressionScope) {
        return false;
      }
      return true;
    }

    const scopes = nodeToScope.get(node);

    if (!scopes || scopes.length === 0) {
      return null;
    }

    // Heuristic selection from all scopes.
    // If you would like to get all scopes, please use ScopeManager#acquireAll.
    if (scopes.length === 1) {
      return scopes[0];
    }

    if (inner) {
      for (let i = scopes.length - 1; i >= 0; --i) {
        const scope = scopes[i];

        if (predicate(scope)) {
          return scope;
        }
      }
    } else {
      for (let i = 0, iz = scopes.length; i < iz; ++i) {
        const scope = scopes[i];

        if (predicate(scope)) {
          return scope;
        }
      }
    }

    return null;
  };

  return nodeToScope;
}

/** Extract the type scope of the given node. */
function extractTypeNodeScopes(
  node: TSESTree.TypeNode | TSParenthesizedType,
  result: ScriptLetCallbackOption,
): Iterable<eslint.Scope.Scope> {
  const scopes = new Set<eslint.Scope.Scope>();
  for (const scope of iterateTypeNodeScopes(node)) {
    scopes.add(scope);
  }

  return scopes;

  /** Iterate the type scope of the given node. */
  function* iterateTypeNodeScopes(
    node: TSESTree.TypeNode | TSParenthesizedType,
  ): Iterable<eslint.Scope.Scope> {
    if (node.type === "TSParenthesizedType") {
      // Skip TSParenthesizedType.
      yield* iterateTypeNodeScopes(node.typeAnnotation);
    } else if (node.type === "TSConditionalType") {
      yield result.getScope(node as any);
      // `falseType` of `TSConditionalType` is sibling scope.
      const falseType: TSESTree.TypeNode = node.falseType;
      yield* iterateTypeNodeScopes(falseType);
    } else if (
      node.type === "TSFunctionType" ||
      node.type === "TSMappedType" ||
      node.type === "TSConstructorType"
    ) {
      yield result.getScope(node as any);
    } else {
      const typeNode: Exclude<TSESTree.TypeNode, TSScope["block"]> = node;
      for (const key of getKeys(typeNode, result.visitorKeys)) {
        for (const child of getNodes(typeNode, key)) {
          yield* iterateTypeNodeScopes(child as TSESTree.TypeNode);
        }
      }
    }
  }
}

/**
 * Remove the references in the type annotation of the given `as` expression.
 * The type annotation is virtual code, so its references must not stay in the scope manager.
 * The references in the type scopes are removed with those scopes, so this removes the rest.
 */
function removeTypeNodeReferences(
  tsAs: TSAsExpression,
  result: ScriptLetCallbackOption,
): void {
  const identifiers = new Set<ESTree.Node>();
  traverseNodes(tsAs.typeAnnotation as TSESTree.TypeNode, {
    visitorKeys: result.visitorKeys,
    enterNode(node) {
      if (node.type === "Identifier") identifiers.add(node);
    },
    leaveNode() {
      // noop
    },
  });
  const scope = result.getScope(tsAs as never);
  for (const reference of [...scope.references]) {
    if (identifiers.has(reference.identifier as ESTree.Identifier)) {
      removeReference(reference, scope);
    }
  }
}
