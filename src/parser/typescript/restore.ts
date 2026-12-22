import type { TSESTree } from "@typescript-eslint/types";
import { traverseNodes } from "../../traverse.js";
import { LinesAndColumns } from "../../context/index.js";
import type { TSESParseForESLintResult } from "./types.js";
import type { SvelteReactiveStatement } from "../../ast/script.js";

/**
 * A function that restores the statement.
 * @param node The node to restore.
 * @param result The result of parsing.
 * @returns
 *   If `false`, it indicates that the specified node was not processed.
 *
 *   If `true`, it indicates that the specified node was processed for processing.
 *   This process will no longer be called.
 */
type RestoreStatementProcess = (
  node: TSESTree.Statement | SvelteReactiveStatement,
  result: TSESParseForESLintResult,
) => boolean;
/**
 * A function that restores the expression.
 * @param node The node to restore.
 * @param result The result of parsing.
 * @returns
 *   If `false`, it indicates that the specified node was not processed.
 *
 *   If `true`, it indicates that the specified node was processed for processing.
 *   This process will no longer be called.
 */
type RestoreExpressionProcess<T extends TSESTree.Expression> = {
  target: T["type"];
  restore: (node: T, result: TSESParseForESLintResult) => boolean;
};

export class RestoreContext {
  private readonly originalLocs: LinesAndColumns;

  private readonly offsets: { original: number; dist: number }[] = [];

  private readonly virtualFragments: { start: number; end: number }[] = [];

  private readonly restoreStatementProcesses: RestoreStatementProcess[] = [];

  private readonly restoreExpressionProcesses: RestoreExpressionProcess<TSESTree.Expression>[] =
    [];

  /** The names in the virtual code and their original names. */
  private readonly renamedIdentifiers = new Map<string, string>();

  public constructor(code: string) {
    this.originalLocs = new LinesAndColumns(code);
  }

  public addRestoreStatementProcess(process: RestoreStatementProcess): void {
    this.restoreStatementProcesses.push(process);
  }

  public addRestoreExpressionProcess<T extends TSESTree.Expression>(
    process: RestoreExpressionProcess<T>,
  ): void {
    this.restoreExpressionProcesses.push(process as never);
  }

  public addRenamedIdentifier(newName: string, originalName: string): void {
    this.renamedIdentifiers.set(newName, originalName);
  }

  public addOffset(offset: { original: number; dist: number }): void {
    this.offsets.push(offset);
  }

  public addVirtualFragmentRange(start: number, end: number): void {
    const peek = this.virtualFragments[this.virtualFragments.length - 1];
    if (peek && peek.end === start) {
      peek.end = end;
      return;
    }
    this.virtualFragments.push({ start, end });
  }

  /**
   * Restore AST nodes
   */
  public restore(result: TSESParseForESLintResult): void {
    remapLocations(result, {
      remapLocation: (n) => this.remapLocation(n),
      removeToken: (token) =>
        this.virtualFragments.some(
          (f) => f.start <= token.range[0] && token.range[1] <= f.end,
        ),
    });

    restoreStatements(result, this.restoreStatementProcesses);
    restoreExpressions(result, this.restoreExpressionProcesses);
    restoreIdentifierNames(result, this.renamedIdentifiers);

    // Adjust program node location
    const firstOffset = Math.min(
      ...[result.ast.body[0], result.ast.tokens?.[0], result.ast.comments?.[0]]
        .filter((t): t is NonNullable<typeof t> => Boolean(t))
        .map((t) => t.range[0]),
    );
    if (firstOffset < result.ast.range[0]) {
      result.ast.range[0] = firstOffset;
      result.ast.loc.start = this.originalLocs.getLocFromIndex(firstOffset);
    }
  }

  private remapLocation(node: TSESTree.Node | TSESTree.Token): void {
    let [start, end] = node.range;
    const startFragment = this.virtualFragments.find(
      (f) => f.start <= start && start < f.end,
    );
    if (startFragment) {
      start = startFragment.end;
    }
    const endFragment = this.virtualFragments.find(
      (f) => f.start < end && end <= f.end,
    );
    if (endFragment) {
      end = endFragment.start;
      if (startFragment === endFragment) {
        start = startFragment.start;
      }
    }

    if (end < start) {
      const w = start;
      start = end;
      end = w;
    }

    const locs = this.originalLocs.getLocations(
      ...this.getRemapRange(start, end),
    );

    node.loc = locs.loc;
    node.range = locs.range;

    if ((node as any).start != null) {
      delete (node as any).start;
    }
    if ((node as any).end != null) {
      delete (node as any).end;
    }
  }

  private getRemapRange(start: number, end: number): TSESTree.Range {
    if (!this.offsets.length) {
      return [start, end];
    }
    let lastStart = this.offsets[0];
    let lastEnd = this.offsets[0];
    for (const offset of this.offsets) {
      if (offset.dist <= start) {
        lastStart = offset;
      }
      if (offset.dist < end) {
        lastEnd = offset;
      } else {
        break;
      }
    }

    const remapStart = lastStart.original + (start - lastStart.dist);
    const remapEnd = lastEnd.original + (end - lastEnd.dist);
    return [remapStart, remapEnd];
  }
}

/** Restore locations */
function remapLocations(
  result: TSESParseForESLintResult,
  {
    remapLocation,
    removeToken,
  }: {
    remapLocation: (node: TSESTree.Node | TSESTree.Token) => void;
    removeToken: (node: TSESTree.Token) => boolean;
  },
) {
  const traversed = new Map<TSESTree.Node, TSESTree.Node | null>();
  // remap locations
  traverseNodes(result.ast, {
    visitorKeys: result.visitorKeys,
    enterNode: (node, parent) => {
      (node as any).parent = parent;
      if (!traversed.has(node)) {
        traversed.set(node, parent);

        remapLocation(node);
      }
    },
    leaveNode: (_node) => {
      // noop
    },
  });
  const tokens: TSESTree.Token[] = [];
  for (const token of result.ast.tokens || []) {
    if (removeToken(token)) {
      continue;
    }
    remapLocation(token);
    tokens.push(token);
  }
  result.ast.tokens = tokens;
  // Virtual code can embed copies of user source (a `$props()` default, the
  // props type text), so comments inside those copies must be dropped too.
  const comments: TSESTree.Comment[] = [];
  for (const comment of result.ast.comments || []) {
    if (removeToken(comment)) {
      continue;
    }
    remapLocation(comment);
    comments.push(comment);
  }
  result.ast.comments = comments;
}

/** Restore statement nodes */
function restoreStatements(
  result: TSESParseForESLintResult,
  restoreStatementProcesses: RestoreStatementProcess[],
) {
  const restoreStatementProcessesSet = new Set(restoreStatementProcesses);
  for (const node of [...result.ast.body]) {
    if (!restoreStatementProcessesSet.size) {
      break;
    }
    for (const proc of restoreStatementProcessesSet) {
      if (proc(node, result)) {
        restoreStatementProcessesSet.delete(proc);
        break;
      }
    }
  }
}

/** Restore `{ $state: $state2 }` and `{ $state: $state2 = 1 }` to the shorthand property */
function restoreShorthand(
  node: TSESTree.Property,
  renamedIdentifiers: ReadonlyMap<string, string>,
) {
  const { key, value } = node;
  const target = value.type === "AssignmentPattern" ? value.left : value;
  if (
    key.type !== "Identifier" ||
    target.type !== "Identifier" ||
    renamedIdentifiers.get(target.name) !== key.name ||
    // The value is only in the virtual code.
    target.range[0] !== target.range[1]
  ) {
    return;
  }
  node.shorthand = true;
  for (const restored of new Set([target, value])) {
    restored.range = [
      key.range[0],
      restored === target ? key.range[1] : restored.range[1],
    ];
    restored.loc = {
      start: { ...key.loc.start },
      end: { ...(restored === target ? key.loc.end : restored.loc.end) },
    };
  }
}

/** Restore the names of the renamed identifiers */
function restoreIdentifierNames(
  result: TSESParseForESLintResult,
  renamedIdentifiers: ReadonlyMap<string, string>,
) {
  if (!renamedIdentifiers.size) return;
  traverseNodes(result.ast, {
    visitorKeys: result.visitorKeys,
    enterNode(node) {
      if (node.type === "Property") {
        restoreShorthand(node, renamedIdentifiers);
      } else if (node.type === "Identifier") {
        node.name = renamedIdentifiers.get(node.name) ?? node.name;
      }
    },
    leaveNode() {
      /* noop */
    },
  });
  for (const token of result.ast.tokens || []) {
    token.value = renamedIdentifiers.get(token.value) ?? token.value;
  }
  // e.g. `@param {typeof $state$_store1} a` in JSDoc
  for (const comment of result.ast.comments || []) {
    for (const [newName, originalName] of renamedIdentifiers) {
      comment.value = comment.value.replaceAll(newName, originalName);
    }
  }
}

/** Restore expression nodes */
function restoreExpressions(
  result: TSESParseForESLintResult,
  restoreExpressionProcesses: RestoreExpressionProcess<TSESTree.Expression>[],
) {
  if (restoreExpressionProcesses.length === 0) return;
  const restoreExpressionProcessesSet = new Set(restoreExpressionProcesses);
  traverseNodes(result.ast, {
    visitorKeys: result.visitorKeys,
    enterNode(node) {
      for (const proc of restoreExpressionProcessesSet) {
        if (proc.target === node.type) {
          if (proc.restore(node, result)) {
            restoreExpressionProcessesSet.delete(proc);
          }
          break;
        }
      }
    },
    leaveNode() {
      /* noop */
    },
  });
}
