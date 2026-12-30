import { createRequire } from "module";
import path from "path";
import type * as ts from "typescript";
import type { ESLintExtendedProgram } from "../index.js";
import type { NormalizedParserOptions } from "../parser-options.js";
import {
  parseScript,
  parseScriptInSvelte,
  parseScriptWithoutAnalyzeScope,
} from "../script.js";
import type { SvelteParseContext } from "../svelte-parse-context.js";
import type { AnalyzeTypeScriptContext } from "./analyze/index.js";
import {
  analyzeTypeScript,
  analyzeTypeScriptInSvelte,
} from "./analyze/index.js";
import { getParser } from "../resolve-parser.js";
import { setParent } from "./set-parent.js";
import type { TSESParseForESLintResult } from "./types.js";
import {
  getCompanionToRefresh,
  getOwnTranslationToRefresh,
  getServedCompanionCode,
  getTypeScriptEstreeCopy,
  getTypeScriptParser,
  getWatchProgramCopiesToRefresh,
  ignoreOwnTranslationReads,
  primeTranslationCache,
  PROJECT_SERVICES,
  reloadCompanionInProjectServices,
  usesOwnTranslationParser,
} from "../../ts-sys-hook.js";
import { getJavaScriptParserOptions } from "./javascript.js";

const RE_DRIVE_LETTER = /^[A-Za-z]:/u;

/**
 * Parse for TypeScript in <script>
 */
export function parseTypeScriptInSvelte(
  code: { script: string; render: string; rootScope: string },
  attrs: Record<string, string | undefined>,
  parserOptions: NormalizedParserOptions,
  context: AnalyzeTypeScriptContext,
  svelteSource: string,
): ESLintExtendedProgram {
  const tsCtx = analyzeTypeScriptInSvelte(code, attrs, parserOptions, context);
  // Without `project`, that parser only calls `@typescript-eslint/parser`.
  const ownTranslation = Boolean(
    parserOptions.project &&
    usesOwnTranslationParser(parserOptions, attrs.lang),
  );

  // Share the shim with the ts.sys hook so projectService reads hit a cache.
  if (parserOptions.filePath) {
    primeTranslationCache(parserOptions.filePath, tsCtx.getCompanionScript());
    // Before the component's own parse, so when the program already holds the
    // companion, the component's rules see it current too, as in a component
    // that imports itself.
    refreshCompanion(parserOptions.filePath, parserOptions, ownTranslation);
  }
  if (!ownTranslation || !parserOptions.filePath) {
    return parseVirtualScript(tsCtx, attrs, parserOptions);
  }
  ignoreOwnTranslationReads(parserOptions.filePath);
  try {
    return parseVirtualScript(tsCtx, attrs, parserOptions);
  } finally {
    // After the component's own parse. See `refreshOwnTranslation`.
    refreshOwnTranslation(
      parserOptions.filePath,
      svelteSource,
      attrs,
      parserOptions,
    );
    ignoreOwnTranslationReads(null);
  }
}

function parseVirtualScript(
  tsCtx: ReturnType<typeof analyzeTypeScriptInSvelte>,
  attrs: Record<string, string | undefined>,
  parserOptions: NormalizedParserOptions,
): ESLintExtendedProgram {
  // Virtual scripts can be parsed repeatedly for the same file. In single-run
  // mode, typescript-eslint falls back to an isolated program on later calls,
  // losing project imports and compiler options.
  let result = parseScriptInSvelte(tsCtx.script, attrs, {
    ...parserOptions,
    disallowAutomaticSingleRunInference: true,
  });
  // Before the JavaScript parse below, which gives a copy of this program.
  if (parserOptions.project != null) rememberProgram(result);
  const jsOptions = getJavaScriptParserOptions(result, attrs, parserOptions);
  if (jsOptions) {
    result = parseScriptInSvelte(tsCtx.script, attrs, jsOptions);
  }

  tsCtx.restoreContext.restore(result as unknown as TSESParseForESLintResult);

  return result;
}

// The latest program typescript-eslint gave for each tsconfig, keyed by the
// tsconfig path. Used to find the programs that hold a companion. This keeps
// one older program per tsconfig alive until the next parse replaces it.
const programsByConfig = new Map<string, ts.Program>();

// The characters that make tinyglobby, which typescript-eslint uses to resolve
// `project`, read a path as a glob.
const GLOB_CHARS = /[!()*+?@[\]{}]/u;

/**
 * `project` and `tsconfigRootDir` options for the given tsconfig paths, or
 * `null` when they cannot be passed. typescript-eslint reads a `project` entry
 * with glob characters as a glob, so a folder like `app (copy)` would match
 * nothing. Paths relative to the closest common folder avoid that in most cases.
 */
function toProjectOptions(
  configFilePaths: string[],
): { project: string[]; tsconfigRootDir: string } | null {
  if (!configFilePaths.length) return null;
  const absolutePaths = configFilePaths.map((p) => path.resolve(p));
  let rootDir = path.dirname(absolutePaths[0]);
  for (;;) {
    const prefix = rootDir.endsWith(path.sep) ? rootDir : rootDir + path.sep;
    if (absolutePaths.every((p) => p.startsWith(prefix))) break;
    const parent = path.dirname(rootDir);
    if (parent === rootDir) return null;
    rootDir = parent;
  }
  const project = absolutePaths.map((p) =>
    path.relative(rootDir, p).split(path.sep).join("/"),
  );
  if (project.some((p) => GLOB_CHARS.test(p))) return null;
  // On Windows, typescript-eslint rejects a `tsconfigRootDir` without a drive
  // letter, such as a UNC path.
  if (process.platform === "win32" && !RE_DRIVE_LETTER.test(rootDir))
    return null;
  return { project, tsconfigRootDir: rootDir };
}

function rememberProgram(result: ESLintExtendedProgram): void {
  const program = result.services?.program as ts.Program | null | undefined;
  const configFilePath = program?.getCompilerOptions().configFilePath;
  if (typeof configFilePath === "string") {
    programsByConfig.set(configFilePath, program!);
  }
}

/**
 * Let the type-aware parser pick up the new content of the `X.svelte.ts`
 * companion that importers see. See `getCompanionToRefresh`.
 */
function refreshCompanion(
  filePath: string,
  parserOptions: NormalizedParserOptions,
  ownTranslation: boolean,
): void {
  // Every project service that holds the companion, whatever the config of
  // the component is. A `.ts` importer can use another config.
  const forServices = getCompanionToRefresh(filePath, PROJECT_SERVICES);
  if (forServices) {
    reloadCompanionInProjectServices(
      forServices.filePath,
      forServices.wasMissing,
    );
  }
  // That parser resolves `./X.svelte` to its own translation, never to the
  // companion. But the programs of typescript-eslint for `.ts` files can
  // hold the companion. Do not ask that parser to parse it.
  const parser = ownTranslation ? getTypeScriptParser() : parserOptions.parser;
  // Each script parser can be another typescript-eslint, with its own programs.
  // A parser named by a string is resolved from each copy of this package,
  // which can reach another installation.
  let reader: unknown = null;
  // `false` turns type-aware parsing off.
  if (parserOptions.project && parser) {
    try {
      reader = getParser({ lang: "ts" }, parser);
    } catch {
      // No such parser.
    }
  }
  const companion =
    reader === null ? null : getCompanionToRefresh(filePath, reader);
  if (companion && parser) refreshInPrograms(companion, parserOptions, parser);
  // Linted without `project`, the watch programs of `.ts` files can still
  // hold the companion.
  const served = companion ?? getServedCompanionCode(filePath);
  if (served) {
    refreshOtherCopies(
      filePath,
      served,
      parserOptions,
      reader === null ? null : getTypeScriptEstreeCopy(reader),
    );
  }
}

/** Parse the companion path, so typescript-eslint updates it in the programs of `parser`. */
function refreshInPrograms(
  companion: { filePath: string; code: string },
  parserOptions: NormalizedParserOptions,
  parser: NormalizedParserOptions["parser"],
): void {
  // Parsing the companion path makes typescript-eslint fire the companion's
  // file watcher in every program that holds it, as it does for a linted file.
  // The companion is no tsconfig's root file, so typescript-eslint also looks
  // for it in each tsconfig in `project`. A tsconfig without it gets its folder
  // watchers fired, which rebuilds every program. So pass only the tsconfigs
  // whose programs hold the companion.
  const projects = [...programsByConfig]
    .filter(([, program]) => program.getSourceFile(companion.filePath))
    .map(([configFilePath]) => configFilePath);
  // typescript-eslint resolves a relative `filePath` against `tsconfigRootDir`,
  // so keep the user's when the path is relative.
  const narrowed = path.isAbsolute(companion.filePath)
    ? toProjectOptions(projects)
    : null;
  // A program that is not passed still updates the companion when it next
  // syncs, through the hooked `ts.sys.readFile`.
  try {
    const result = parseScriptWithoutAnalyzeScope(
      companion.code,
      { lang: "ts" },
      {
        ...parserOptions,
        parser,
        ...(narrowed ?? { project: parserOptions.project }),
        filePath: companion.filePath,
        disallowAutomaticSingleRunInference: true,
      },
    );
    // A program that holds the companion, so later refreshes can skip the
    // other tsconfigs even when no component in it is linted.
    rememberProgram(result);
  } catch {
    // The refresh is best effort. Linting the component itself has succeeded.
    // typescript-eslint fires the companion's watchers before it looks for a
    // program, so they are told even when the parse throws.
  }
}

/**
 * Tell the watch programs of the copies of typescript-estree other than
 * `ownCopy` that read the companion about its new code. See
 * `getWatchProgramCopiesToRefresh`.
 */
function refreshOtherCopies(
  filePath: string,
  companion: { filePath: string; code: string },
  parserOptions: NormalizedParserOptions,
  ownCopy: string | null,
): void {
  for (const { copy, configs } of getWatchProgramCopiesToRefresh(
    filePath,
    companion.code,
    ownCopy,
  )) {
    // The tsconfig files that copy has read. One of them holds the companion,
    // and typescript-estree looks in the programs it has first, so the others
    // are not rebuilt.
    const projectOptions = toProjectOptions(configs);
    if (!projectOptions) continue;
    try {
      const estree = createRequire(import.meta.url)(
        path.join(copy, "dist", "index.js"),
      ) as {
        parseAndGenerateServices: (
          code: string,
          options: Record<string, unknown>,
        ) => unknown;
      };
      // Like the parse of the companion above, it fires the companion's
      // watchers in that copy.
      estree.parseAndGenerateServices(companion.code, {
        ...projectOptions,
        filePath: companion.filePath,
        // Spread through, though not part of the typed interface.
        extraFileExtensions: (parserOptions as Record<string, unknown>)
          .extraFileExtensions,
        disallowAutomaticSingleRunInference: true,
        loc: true,
        range: true,
      });
    } catch {
      // The refresh is best effort.
    }
  }
}

/**
 * Let a parser with its own `X.svelte.tsx` translation read the component
 * again. It never resolves `./X.svelte` to the companion.
 *
 * That parser tells TypeScript that the file it parses and the one it parsed
 * before have changed. So this parse makes its next parse read the component
 * again. That parser gives its current file's own text for the component, so
 * this runs after the component's parse, not before.
 */
function refreshOwnTranslation(
  filePath: string,
  svelteSource: string,
  attrs: Record<string, string | undefined>,
  parserOptions: NormalizedParserOptions,
): void {
  const translationPath = getOwnTranslationToRefresh(filePath, svelteSource);
  if (translationPath === null) return;
  try {
    parseScriptWithoutAnalyzeScope("export {};", attrs, {
      ...parserOptions,
      filePath: translationPath,
    });
  } catch {
    // The refresh is best effort. Linting the component itself has succeeded.
  }
}

/**
 * Parse for TypeScript
 */
export function parseTypeScript(
  code: string,
  attrs: Record<string, string | undefined>,
  parserOptions: NormalizedParserOptions,
  svelteParseContext: SvelteParseContext,
): ESLintExtendedProgram {
  const tsCtx = analyzeTypeScript(
    code,
    attrs,
    parserOptions,
    svelteParseContext,
  );

  let result = parseScript(tsCtx.script, attrs, {
    ...parserOptions,
    disallowAutomaticSingleRunInference: true,
  });
  const jsOptions = getJavaScriptParserOptions(result, attrs, parserOptions);
  if (jsOptions) {
    result = parseScript(tsCtx.script, attrs, jsOptions);
  }
  setParent(result);

  tsCtx.restoreContext.restore(result as unknown as TSESParseForESLintResult);

  return result;
}
