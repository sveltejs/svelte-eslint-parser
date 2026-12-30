import fs from "fs";
import path from "path";
import { createRequire } from "module";
import { fileURLToPath } from "url";
import * as util from "util";
import { isMainThread } from "worker_threads";
import type { NormalizedParserOptions } from "./parser/parser-options.js";
import { normalizeParserOptions } from "./parser/parser-options.js";
import { getParserForLang } from "./parser/resolve-parser.js";
import { svelteToVirtualTypeScript } from "./parser/svelte-to-virtual-ts.js";
import { compilerVersion } from "./parser/svelte-version.js";
import { loadModuleCopies, loadNewestModule } from "./utils/cjs-module.js";

/**
 * Hook that intercepts `ts.sys.readFile` and returns virtual TypeScript for
 * `.svelte` paths. ESLint's own reads go through `fs` and are unaffected.
 *
 * `SVELTE_ESLINT_PARSER_EXPERIMENTAL_TS_SYS_HOOK` selects the mode:
 * - unset or empty: on and silent.
 * - any other value but `0` and `1`: on, with one warning about the value
 *   from the main thread.
 * - `1`: on, with warnings when a precondition fails (extraFileExtensions
 *   includes '.svelte', type-aware lint is on, the TS instance is reachable
 *   through CJS require.cache), so users can see why the hook does nothing.
 *   Each thread that parses files checks its own, so ESLint's `--concurrency`
 *   workers each print their own.
 * - `0`: off. Nothing is loaded or patched.
 *
 * The hook installs at import, before ESLint lints any file. A program that
 * typescript-eslint creates before the hook is installed never sees it: the
 * project service copies `ts.sys`, and watch programs do not re-resolve
 * `.svelte` imports. So the install cannot wait for a parse to prove that the
 * setup is type-aware. Without a TypeScript program in the process the patch
 * changes nothing, as only TypeScript calls `ts.sys`.
 */

const ENV_FLAG = "SVELTE_ESLINT_PARSER_EXPERIMENTAL_TS_SYS_HOOK";

interface TranslationEntry {
  mtimeMs: number;
  // Set when the component was parsed, not only read by TypeScript. This also
  // keeps an unsaved buffer, so it is used whatever the current options are.
  primed: boolean;
  // The copy that was asked first for the translation, and what in its options
  // changes it. See `getTranslationOptionsKey`.
  copy: ParserCopy;
  optionsKey: string;
  // `null` means "no virtual translation at this mtime" — a negative cache
  // so unsupported `.svelte` files don't pay a full Svelte parse on every read.
  virtualCode: string | null;
}

interface TsLike {
  sys?: {
    readFile?: (path: string, encoding?: string) => string | undefined;
    fileExists?: (path: string) => boolean;
    realpath?: (path: string) => string;
    useCaseSensitiveFileNames?: boolean;
  };
  server?: {
    ProjectService?: { prototype: ProjectServiceLike };
  };
}

// The parts of tsserver's `ProjectService` and `ScriptInfo` the hook uses.
interface ProjectServiceLike {
  openClientFile: (...args: unknown[]) => unknown;
  getScriptInfo: (fileName: string) => ScriptInfoLike | undefined;
  reloadProjects?: () => void;
}

interface ScriptInfoLike {
  isScriptOpen?: () => boolean;
  reloadFromFile?: () => boolean;
}

// TypeScript does not recognise the `.svelte` extension, so module resolution
// falls back to appending `.ts` and probes `X.svelte.ts`. Serving the
// component's virtual TypeScript there makes the import resolve to the real
// prop types instead of Svelte's permissive ambient `declare module '*.svelte'`.
const SVELTE_COMPANION_SUFFIX = ".svelte.ts";
// A `package.json` `imports`/`exports` target gets no implicit extension, so
// a `*.svelte` target probes only `X.d.svelte.ts`, which TypeScript loads only
// with `allowArbitraryExtensions`. Adding the companion and `X.svelte.d.ts` as
// fallbacks after the original target makes it resolve like a relative
// `./X.svelte` import, while a real `X.d.svelte.ts` still wins. Each field's
// subpath keys start with its own prefix.
// The names a `project` tsconfig file usually has.
const TSCONFIG_FILE = /^[jt]sconfig\b.*\.json$/iu;

const SUBPATH_FIELDS = [
  ["imports", "#"],
  ["exports", "."],
] as const;

// The hook serves no companion next to a shipped `X.svelte.d.ts`, so that one
// comes last, as TypeScript probes it for a relative import.
const COMPANION_FALLBACKS = [".ts", ".d.ts"] as const;
// `OWN_TRANSLATION_PARSER` serves `X.svelte.tsx` when there are no shipped types.
const OWN_TRANSLATION_FALLBACKS = [".ts", ".d.ts", ".tsx"] as const;

type SubpathTarget =
  string | SubpathTarget[] | { [condition: string]: SubpathTarget };

/** A copy of this package. Each can use another Svelte compiler and reach other packages. */
interface ParserCopy {
  svelte: string;
  translate: typeof svelteToVirtualTypeScript;
  /** The options of its latest parse. */
  activeParserOptions: NormalizedParserOptions | null;
  /** The options for a translation that is requested before its first parse. */
  getFallbackParserOptions: () => NormalizedParserOptions[];
}

/**
 * The code TypeScript has read for a component. Programs and project services
 * read at different times, so they can hold different codes. Each new code is a
 * new revision, and a reader is stale until it is refreshed to the last one.
 */
interface ServedCode {
  code: string;
  revision: number;
  /** The revision that each reader was refreshed to. A reader is a script parser or `PROJECT_SERVICES`. */
  refreshed: Map<unknown, number>;
}

interface HookState {
  // The most recently parsing copy first, then the most recently loaded one.
  copies: ParserCopy[];
  translations: Map<string, TranslationEntry>;
  // `.svelte` paths whose companion TypeScript has read. Only those companions
  // need a refresh after a parse. Keys come from `fileKey`.
  servedCompanions: Map<string, ServedCode>;
  // The `.svelte` sources the programs of `OWN_TRANSLATION_PARSER` have read
  // since the last refresh. An empty set means a refresh no program has read
  // yet. Keys come from `fileKey`.
  ownTranslationReads: Map<string, Set<string>>;
  // The latest linted source of each component, with the mtime it was linted
  // at, so those programs see an unsaved buffer too. Keys come from `fileKey`.
  ownLintedSources: Map<string, { mtimeMs: number; source: string }>;
  // The component whose own reads are not counted in `ownTranslationReads`.
  // See `ignoreOwnTranslationReads`.
  ownReadsIgnoredKey: string | null;
  // The companions each copy of typescript-estree has read into its watch
  // programs, with the code it last read or was told about, by the folder of
  // that copy. Keys come from `fileKey`.
  watchProgramReads: Map<string, Map<string, string>>;
  // The tsconfig files each copy of typescript-estree has read, by its folder.
  watchProgramConfigs: Map<string, Set<string>>;
  patchedSysObjects: WeakSet<object>;
  patchedProjectServicePrototypes: WeakSet<object>;
  // Project services typescript-eslint has used, seen through `openClientFile`.
  // Weak, so that `clearCaches()` of typescript-eslint can release them.
  projectServices: Set<WeakRef<ProjectServiceLike>>;
  knownProjectServices: WeakSet<ProjectServiceLike>;
  installed: boolean;
  parserOptionsInspected: boolean;
  patchAppliedCount: number;
  primeStoredCount: number;
  svelteReadFileCount: number;
  // The collision warning sits in a hot resolution path, so it fires at most
  // once per process rather than once per file.
  companionConflictWarned: boolean;
  // `useCaseSensitiveFileNames` of the first patched `ts.sys`.
  tsCaseSensitiveFileNames: boolean | undefined;
}

// A process can load several copies of this package, e.g. one nested under a
// plugin. They share one `ts.sys`, so they share the hook: the first copy
// patches it, and the others find it patched. Its caches are shared too, so
// what one copy parses is what the patched `ts.sys` serves, and a companion it
// serves is one the parsing copy refreshes. Bump the version when the state
// changes shape, so copies with different shapes keep apart.
const HOOK_STATE_KEY = Symbol.for("svelte-eslint-parser.ts-sys-hook.v1");
const state: HookState = ((globalThis as Record<symbol, HookState | undefined>)[
  HOOK_STATE_KEY
] ??= {
  copies: [],
  translations: new Map(),
  servedCompanions: new Map(),
  ownTranslationReads: new Map(),
  ownLintedSources: new Map(),
  ownReadsIgnoredKey: null,
  watchProgramReads: new Map(),
  watchProgramConfigs: new Map(),
  patchedSysObjects: new WeakSet(),
  patchedProjectServicePrototypes: new WeakSet(),
  projectServices: new Set(),
  knownProjectServices: new WeakSet(),
  installed: false,
  parserOptionsInspected: false,
  patchAppliedCount: 0,
  primeStoredCount: 0,
  svelteReadFileCount: 0,
  companionConflictWarned: false,
  tsCaseSensitiveFileNames: undefined,
});
const {
  translations,
  servedCompanions,
  ownTranslationReads,
  ownLintedSources,
  watchProgramReads,
  watchProgramConfigs,
  patchedSysObjects,
  patchedProjectServicePrototypes,
  projectServices,
} = state;
// `SVELTE_ESLINT_PARSER_EXPERIMENTAL_TS_SYS_HOOK=1`. Warnings are only printed
// then, so the default mode is silent.
let verbose = false;

/** The reader for every project service. They are all refreshed together. */
export const PROJECT_SERVICES = "projectServices";

let fallbackParserOptions: NormalizedParserOptions[] | undefined,
  caseSensitiveFileSystem: boolean | undefined;
const thisCopy: ParserCopy = {
  svelte: compilerVersion,
  translate: svelteToVirtualTypeScript,
  activeParserOptions: null,
  getFallbackParserOptions,
};
// Whether this copy has run `installTsSysHook`.
let installedHere = false;
// Each copy scans again at its first parse, because the config that loads it
// can also load another TypeScript.
let needsParseTimeRescan = false;

/** Put this copy first. It then translates what TypeScript reads. */
function useThisCopyFirst(): void {
  if (state.copies[0] === thisCopy) return;
  const index = state.copies.indexOf(thisCopy);
  if (index >= 0) state.copies.splice(index, 1);
  state.copies.unshift(thisCopy);
}

function warn(msg: string): void {
  if (!verbose) return;
  writeWarning(msg);
}

function writeWarning(msg: string): void {
  process.stderr.write(`[svelte-eslint-parser:ts-sys-hook] WARNING: ${msg}\n`);
}

/** Called from `parseForESLint` so translation has the user's parser config. */
export function rememberParserOptions(options: NormalizedParserOptions): void {
  const previous = thisCopy.activeParserOptions;
  thisCopy.activeParserOptions = options;
  useThisCopyFirst();

  // Redo the translations that the other options gave. With the same script
  // parser, only a component that failed can differ, and it fails again.
  if (previous === null || previous.parser !== options.parser) {
    for (const [key, entry] of translations) {
      if (!entry.primed && (previous === null || entry.virtualCode === null)) {
        translations.delete(key);
      }
    }
  }

  if (state.installed && verbose && !state.parserOptionsInspected) {
    state.parserOptionsInspected = true;
    inspectParserOptions(options);
  }

  // Catch a TypeScript instance that landed in `require.cache` between
  // `installTsSysHook` and the first parse (e.g. typescript-eslint loaded
  // after svelte-eslint-parser in `eslint.config.js`). Walking on every
  // subsequent parse would be wasteful and gains nothing — TS instances
  // are not added back later in a typical lint run.
  if (!needsParseTimeRescan) return;
  needsParseTimeRescan = false;
  patchAllLoadedTypeScripts();
}

function inspectParserOptions(options: NormalizedParserOptions): void {
  // `extraFileExtensions` lives on the raw options object; normalize spreads
  // it through, even though it isn't part of the typed interface.
  const raw = options as unknown as Record<string, unknown>;
  const extra = raw.extraFileExtensions;
  const hasSvelteExt =
    Array.isArray(extra) && (extra as unknown[]).includes(".svelte");
  if (!hasSvelteExt) {
    warn(
      "parserOptions.extraFileExtensions does not include '.svelte'. " +
        "ts.sys.readFile will not be called for .svelte paths, so the hook " +
        "cannot speed anything up.",
    );
  }
  if (
    options.project == null &&
    options.projectService == null &&
    options.EXPERIMENTAL_useProjectService == null
  ) {
    warn(
      "neither `project` nor `projectService` is configured. The hook only " +
        "helps when typescript-eslint is doing type-aware lint.",
    );
  }
}

/** Seed the cache so a later `ts.sys.readFile` skips re-translating. */
export function primeTranslationCache(
  filePath: string,
  virtualCode: string,
): void {
  if (!state.installed) return;
  // Always keep the latest parse, even an unsaved buffer: refreshed companions
  // and later `ts.sys` reads then see what was linted last, as typescript-eslint
  // does for a linted `.ts` file.
  const mtimeMs = statMtimeMs(filePath);
  if (mtimeMs === null) return;
  translations.set(fileKey(filePath), {
    mtimeMs,
    virtualCode,
    primed: true,
    copy: thisCopy,
    optionsKey: getTranslationOptionsKey(thisCopy),
  });
  state.primeStoredCount++;
}

function statMtimeMs(filePath: string): number | null {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return null;
  }
}

function realFileExists(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/** Virtual code of the `X.svelte` behind a probed `X.svelte.ts`, or `null` to fall through. */
function translateCompanion(companionPath: string): string | null {
  if (!companionPath.endsWith(SVELTE_COMPANION_SUFFIX)) return null;
  const sveltePath = companionPath.slice(0, -".ts".length);
  // A real runes module wins; never shadow it.
  if (realFileExists(companionPath)) {
    warnCompanionConflict(companionPath, sveltePath);
    return null;
  }
  // TypeScript probes `X.svelte.ts` for an explicit `./X.svelte.js` import too.
  const jsModulePath = `${sveltePath}.js`;
  if (realFileExists(jsModulePath)) {
    warnCompanionConflict(jsModulePath, sveltePath);
    return null;
  }
  // A package's own `X.svelte.d.ts`, as `svelte-package` emits, wins too.
  // TypeScript probes `X.svelte.ts` first, so a companion would put a
  // translation of the source in place of the types the package declares.
  if (realFileExists(`${sveltePath}.d.ts`)) return null;
  return translateOnDemand(sveltePath);
}

/** `packageJsonText` with every `.svelte` subpath target falling back to its `X.svelte.ts` companion. */
function redirectSvelteSubpathTargets(
  packageJsonText: string,
  getFallbacks: () => readonly string[],
): string {
  if (
    !SUBPATH_FIELDS.some(([field]) => packageJsonText.includes(`"${field}"`))
  ) {
    return packageJsonText;
  }
  let packageJson: unknown;
  try {
    packageJson = JSON.parse(packageJsonText);
  } catch {
    return packageJsonText;
  }
  if (!isRecord(packageJson)) return packageJsonText;

  const fallbacks = getFallbacks();
  let changed = false;
  for (const [field, prefix] of SUBPATH_FIELDS) {
    const value = packageJson[field];
    const redirected = isSubpathMap(value, prefix)
      ? redirectSubpathMap(value, fallbacks)
      : redirectRootTarget(field, value, fallbacks);
    if (redirected !== value) {
      packageJson[field] = redirected;
      changed = true;
    }
  }
  return changed ? JSON.stringify(packageJson) : packageJsonText;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Whether `value` maps subpaths to targets, rather than being the bare target of the package root. */
function isSubpathMap(
  value: unknown,
  prefix: string,
): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    Object.keys(value).every((subpath) => subpath.startsWith(prefix))
  );
}

/** An `exports` value that is the package root's own target; `imports` has no such form. */
function redirectRootTarget(
  field: string,
  value: unknown,
  fallbacks: readonly string[],
): unknown {
  if (field !== "exports") return value;
  return toCompanionTarget(value, fallbacks) ?? value;
}

function redirectSubpathMap(
  subpaths: Record<string, unknown>,
  fallbacks: readonly string[],
): Record<string, unknown> {
  const redirected: Record<string, unknown> = {};
  let changed = false;
  for (const [subpath, target] of Object.entries(subpaths)) {
    if (subpath.endsWith("*") && !(`${subpath}.svelte` in subpaths)) {
      // Every `*` in a target is replaced, so `./src/*/*` cannot be extended
      // with a suffix; only a single trailing `*` is.
      const sibling = mapTargetLeaves(target, (leaf) =>
        isRelative(leaf) && leaf.indexOf("*") === leaf.length - 1
          ? withFallbacks(`${leaf}.svelte`, fallbacks)
          : null,
      );
      if (sibling !== null) {
        redirected[`${subpath}.svelte`] = sibling;
        changed = true;
      }
    }
    const companion = toCompanionTarget(target, fallbacks);
    if (companion !== null) changed = true;
    redirected[subpath] = companion ?? target;
  }
  return changed ? redirected : subpaths;
}

/**
 * `target` with each `./X.svelte` leaf falling back to `fallbacks`, or
 * `null` when some leaf is not one. A bare specifier is left to TypeScript's
 * package resolution, which appends `.ts` itself.
 */
function toCompanionTarget(
  target: unknown,
  fallbacks: readonly string[],
): SubpathTarget | null {
  return mapTargetLeaves(target, (leaf) =>
    isRelative(leaf) && leaf.endsWith(".svelte")
      ? withFallbacks(leaf, fallbacks)
      : null,
  );
}

/**
 * TypeScript tries each entry of a fallback array in turn, so the original
 * `./X.svelte` keeps a real `X.d.svelte.ts` ahead of the others.
 */
function withFallbacks(
  svelteTarget: string,
  fallbacks: readonly string[],
): string[] {
  return [
    svelteTarget,
    ...fallbacks.map((extension) => `${svelteTarget}${extension}`),
  ];
}

function isRelative(target: string): boolean {
  return target.startsWith("./");
}

/** `target` with each string leaf mapped, or `null` when any leaf maps to `null`. */
function mapTargetLeaves(
  target: unknown,
  mapLeaf: (leaf: string) => SubpathTarget | null,
): SubpathTarget | null {
  if (typeof target === "string") return mapLeaf(target);
  if (Array.isArray(target)) {
    const mapped: SubpathTarget[] = [];
    for (const fallback of target) {
      const mappedFallback = mapTargetLeaves(fallback, mapLeaf);
      if (mappedFallback === null) return null;
      if (Array.isArray(mappedFallback)) mapped.push(...mappedFallback);
      else mapped.push(mappedFallback);
    }
    return mapped;
  }
  if (!isRecord(target)) return null;
  const mapped: Record<string, SubpathTarget> = {};
  for (const [condition, conditionTarget] of Object.entries(target)) {
    const mappedTarget = mapTargetLeaves(conditionTarget, mapLeaf);
    if (mappedTarget === null) return null;
    mapped[condition] = mappedTarget;
  }
  return mapped;
}

/**
 * What typescript-eslint uses to key paths: the patched `ts.sys`'s
 * `useCaseSensitiveFileNames`. Before any `ts.sys` is patched, the same check
 * TypeScript does, on this file instead of `typescript.js`.
 */
function isFileSystemCaseSensitive(): boolean {
  if (state.tsCaseSensitiveFileNames !== undefined) {
    return state.tsCaseSensitiveFileNames;
  }
  if (caseSensitiveFileSystem !== undefined) return caseSensitiveFileSystem;
  if (process.platform === "win32") return (caseSensitiveFileSystem = false);
  const file = fileURLToPath(import.meta.url);
  const swapped = file.replace(/\w/gu, (ch) =>
    ch === ch.toUpperCase() ? ch.toLowerCase() : ch.toUpperCase(),
  );
  caseSensitiveFileSystem = swapped === file || !fs.existsSync(swapped);
  return caseSensitiveFileSystem;
}

/**
 * The key for a path in `translations` and `servedCompanions`.
 * typescript-eslint lower-cases paths on case-insensitive file systems before
 * they reach `ts.sys.readFile`, but a parse gets the path as given. Both must
 * find the same entry, or `ts.sys.readFile` misses the latest parse.
 */
function fileKey(filePath: string): string {
  const resolved = path.resolve(filePath);
  return isFileSystemCaseSensitive() ? resolved : resolved.toLowerCase();
}

/** Record the code that TypeScript reads for a component. */
function recordServedCode(
  map: Map<string, ServedCode>,
  key: string,
  code: string,
): void {
  const served = map.get(key);
  if (!served) {
    map.set(key, { code, revision: 0, refreshed: new Map() });
  } else if (served.code !== code) {
    served.code = code;
    served.revision++;
  }
}

/**
 * Whether `reader` may hold another code than `code`. If so, the caller must
 * refresh it. It is not asked to do so again for the same code.
 */
function startRefresh(
  map: Map<string, ServedCode>,
  key: string,
  code: string,
  reader: unknown,
): boolean {
  recordServedCode(map, key, code);
  const { revision, refreshed } = map.get(key)!;
  // Every reader already has this code, as in a CLI run. A refresh would
  // only make typescript-eslint update its programs for nothing.
  if (revision === 0 || refreshed.get(reader) === revision) return false;
  refreshed.set(reader, revision);
  return true;
}

/**
 * The companion TypeScript has read for `sveltePath`, with its current virtual
 * code, or `null` when `reader` needs no refresh.
 *
 * typescript-eslint only tells TypeScript about changes to the file being
 * linted. Linting `X.svelte` updates `X.svelte` in the program, but importers
 * resolve `./X.svelte` to the separate `X.svelte.ts` companion, which keeps
 * its old content. Parsing the companion path with this code makes
 * typescript-eslint update it the same way as a linted file.
 */
export function getCompanionToRefresh(
  sveltePath: string,
  reader: unknown,
): { filePath: string; code: string; wasMissing: boolean } | null {
  const served = getServedCompanionCode(sveltePath);
  if (!served) return null;
  const key = fileKey(sveltePath);
  // TypeScript found no companion the first time, e.g. as the component did
  // not parse. Its programs keep that failed resolution.
  const wasMissing = servedCompanions.get(key)!.code === MISSING_COMPANION;
  if (!startRefresh(servedCompanions, key, served.code, reader)) return null;
  return { ...served, wasMissing };
}

/**
 * The companion TypeScript has looked for, for `sveltePath`, with its current
 * virtual code, or `null` when there is none.
 */
export function getServedCompanionCode(
  sveltePath: string,
): { filePath: string; code: string } | null {
  if (!state.installed) return null;
  if (!servedCompanions.has(fileKey(sveltePath))) return null;
  const companionPath = `${sveltePath}.ts`;
  const code = translateCompanion(companionPath);
  return code === null ? null : { filePath: companionPath, code };
}

// The served code of a companion TypeScript looked for and did not find.
const MISSING_COMPANION = "";

/** Remember that TypeScript looked for the companion of an existing component and did not find it. */
function recordMissingCompanion(companionPath: string): void {
  const sveltePath = companionPath.slice(0, -".ts".length);
  const key = fileKey(sveltePath);
  if (
    servedCompanions.has(key) ||
    !realFileExists(sveltePath) ||
    // Real modules and a package's own declarations win. See `translateCompanion`.
    realFileExists(`${sveltePath}.js`) ||
    realFileExists(`${sveltePath}.d.ts`)
  ) {
    return;
  }
  servedCompanions.set(key, {
    code: MISSING_COMPANION,
    revision: 0,
    refreshed: new Map(),
  });
}

/**
 * The `X.svelte.tsx` path to refresh in the programs of `OWN_TRANSLATION_PARSER`
 * after `source`, the linted source of `sveltePath`, or `null` when every
 * program that read the component has read `source`.
 *
 * That parser only tells TypeScript about changes to the linted `X.svelte`,
 * while importers resolve to its separate `X.svelte.tsx`.
 */
export function getOwnTranslationToRefresh(
  sveltePath: string,
  source: string,
): string | null {
  if (!state.installed) return null;
  const key = fileKey(sveltePath);
  const mtimeMs = statMtimeMs(sveltePath);
  if (mtimeMs !== null) ownLintedSources.set(key, { mtimeMs, source });
  const reads = ownTranslationReads.get(key);
  // No program holds the component yet.
  if (reads === undefined) return null;
  if (reads.size === 1 && reads.has(source)) return null;
  // Refresh again until a program reads the component. That parser reads its
  // own buffer instead when the component is its current file.
  reads.clear();
  return `${sveltePath}.tsx`;
}

/**
 * Stop or start counting the reads of `sveltePath` in `ownTranslationReads`.
 *
 * The programs of `OWN_TRANSLATION_PARSER` also read a component in `include`
 * as their own root file, which tells nothing about its `X.svelte.tsx`. They
 * read it while the component is parsed and refreshed, so those reads are not
 * counted.
 */
export function ignoreOwnTranslationReads(sveltePath: string | null): void {
  state.ownReadsIgnoredKey = sveltePath === null ? null : fileKey(sveltePath);
}

/** What `OWN_TRANSLATION_PARSER` reads for a `.svelte` path: the latest linted source when it is not saved over. */
function readForOwnTranslation(
  filePath: string,
  readFile: () => string | undefined,
): string | undefined {
  const key = fileKey(filePath);
  const linted = ownLintedSources.get(key);
  const text =
    linted !== undefined && linted.mtimeMs === statMtimeMs(filePath)
      ? linted.source
      : readFile();
  if (text === undefined || key === state.ownReadsIgnoredKey) return text;
  const reads = ownTranslationReads.get(key);
  if (reads) reads.add(text);
  else ownTranslationReads.set(key, new Set([text]));
  return text;
}

/**
 * Re-read the companion in every project service that holds it.
 *
 * typescript-eslint's project service does not watch the disk, and only the
 * linted file is opened with new content. The companion is never opened, so
 * it is reloaded through the hooked `ts.sys.readFile` instead. Opening it as
 * a client file would move it out of the configured project.
 */
export function reloadCompanionInProjectServices(
  companionPath: string,
  wasMissing: boolean,
): void {
  for (const ref of projectServices) {
    const service = ref.deref();
    if (!service) {
      projectServices.delete(ref);
      continue;
    }
    if (wasMissing) {
      // The projects keep the failed resolution, and the companion has no
      // script info yet. This is rare: a component fixed after it was imported.
      service.reloadProjects?.();
      continue;
    }
    const info = service.getScriptInfo(companionPath);
    if (!info || info.isScriptOpen?.()) continue;
    info.reloadFromFile?.();
  }
}

/**
 * Only a real `X.svelte.ts` next to a real `X.svelte` costs the user anything:
 * the guard above suppresses the virtual companion, so `./X.svelte` resolves to
 * the runes module and the component's prop types stay unavailable.
 */
function warnCompanionConflict(
  companionPath: string,
  sveltePath: string,
): void {
  if (state.companionConflictWarned) return;
  if (!realFileExists(sveltePath)) return;
  state.companionConflictWarned = true;
  warn(
    `${sveltePath} and ${companionPath} both exist. TypeScript resolves ` +
      `imports of '${path.basename(sveltePath)}' to the module, so component ` +
      "prop types are not available for this component. The lint rule " +
      "'svelte/no-conflicting-module-names' (eslint-plugin-svelte >= 3.22.0) " +
      "reports this name collision.",
  );
}

function readUtf8(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, "utf-8");
  } catch {
    return null;
  }
}

/** The TypeScript parser that typescript-eslint uses for `.ts` files, if found. */
export function getTypeScriptParser():
  NormalizedParserOptions["parser"] | null {
  const [options] = getFallbackParserOptions();
  return options ? getParserForLang("ts", options.parser) : null;
}

/**
 * Fallback options for translations requested before the first `.svelte`
 * parse, one for each parser copy, the newest directly reachable one first.
 */
function getFallbackParserOptions(): NormalizedParserOptions[] {
  if (fallbackParserOptions !== undefined) return fallbackParserOptions;
  const parsers: unknown[] = [];
  try {
    parsers.push(loadNewestModule("@typescript-eslint/parser"));
  } catch {
    // The parser may only be reachable through `typescript-eslint`.
  }
  // A copy may fail to parse what another one parses, e.g. with an older
  // TypeScript.
  for (const parser of loadModuleCopies("@typescript-eslint/parser", [
    "typescript-eslint",
  ])) {
    if (!parsers.includes(parser)) parsers.push(parser);
  }
  // As the documented language map does, so a JavaScript component is not
  // typed before the first parse and then left untyped after it.
  fallbackParserOptions = parsers.map((parser) =>
    normalizeParserOptions({ parser: { ts: parser, typescript: parser } }),
  );
  return fallbackParserOptions;
}

// A `<script lang="ts">` or `<script lang="typescript">`. Other attributes,
// such as `generics`, can hold a `>` in quotes.
const TS_SCRIPT =
  /<script\b(?:[^"'>]|"[^"]*"|'[^']*')*?\slang\s*=\s*["']?(?:ts|typescript)\b/iu;

function translateWith(
  copy: ParserCopy,
  filePath: string,
  source: string,
): string | null {
  const active = copy.activeParserOptions;
  for (const options of active ? [active] : copy.getFallbackParserOptions()) {
    const virtualCode = copy.translate(filePath, source, options);
    if (virtualCode !== null) return virtualCode;
  }
  if (!active || !TS_SCRIPT.test(source)) return null;
  // The latest parse may have used options for JavaScript only, e.g. from
  // another config block. A TypeScript component still needs a TypeScript parser.
  for (const options of copy.getFallbackParserOptions()) {
    const virtualCode = copy.translate(filePath, source, options);
    if (virtualCode !== null) return virtualCode;
  }
  return null;
}

/**
 * What in the options of `copy` changes a translation, besides the script
 * parser. Two workspaces can use the same copy with another runes setting.
 */
function getTranslationOptionsKey(copy: ParserCopy): string {
  const options = copy.activeParserOptions;
  if (!options) return "";
  // Spread through, though not part of the typed interface. Without it, each
  // component reads its own `svelte.config.js`.
  const configRunes = (
    options as { svelteConfig?: { compilerOptions?: { runes?: unknown } } }
  ).svelteConfig?.compilerOptions?.runes;
  return JSON.stringify([
    options.svelteFeatures?.runes,
    typeof configRunes === "function" ? "function" : configRunes,
  ]);
}

// The version of the Svelte that each folder resolves, or `null`.
const svelteVersionByFolder = new Map<string, string | null>();

function getSvelteVersionOf(folder: string): string | null {
  let version = svelteVersionByFolder.get(folder);
  if (version !== undefined) return version;
  version = null;
  try {
    const packageJsonPath = createRequire(path.join(folder, "_.js")).resolve(
      "svelte/package.json",
    );
    const packageJson: unknown = JSON.parse(readUtf8(packageJsonPath) ?? "");
    if (isRecord(packageJson) && typeof packageJson.version === "string") {
      version = packageJson.version;
    }
  } catch {
    // No Svelte there.
  }
  svelteVersionByFolder.set(folder, version);
  return version;
}

/**
 * The copies to translate `filePath` with, in order: first those with the
 * Svelte that the component's folder resolves, as the latest parse can be in
 * another workspace. An older Svelte can translate a component it does not
 * fully understand, such as one with runes.
 */
function getCopiesFor(filePath: string): ParserCopy[] {
  // Before `installTsSysHook`, only this copy uses the state.
  const copies = state.copies.length ? state.copies : [thisCopy];
  if (copies.length === 1) return copies;
  const version = getSvelteVersionOf(path.dirname(filePath));
  const matching = copies.filter((copy) => copy.svelte === version);
  if (!matching.length || matching.length === copies.length) return copies;
  return [...matching, ...copies.filter((copy) => copy.svelte !== version)];
}

function translateOnDemand(filePath: string): string | null {
  const copies = getCopiesFor(filePath);

  const mtimeMs = statMtimeMs(filePath);
  if (mtimeMs === null) return null;

  const key = fileKey(filePath);
  const copy = copies[0];
  const optionsKey = getTranslationOptionsKey(copy);
  const cached = translations.get(key);
  if (
    cached?.mtimeMs === mtimeMs &&
    // Another copy or other options can give another translation.
    (cached.primed ||
      (cached.copy === copy && cached.optionsKey === optionsKey))
  ) {
    return cached.virtualCode;
  }

  const svelteSource = readUtf8(filePath);
  let virtualCode: string | null = null;
  if (svelteSource !== null) {
    // A copy can have options for JavaScript only, an older Svelte compiler, or
    // no TypeScript parser. Another one may still translate the component.
    for (const candidate of copies) {
      virtualCode = translateWith(candidate, filePath, svelteSource);
      if (virtualCode !== null) break;
    }
  }
  // Store the outcome — including `null` — to negative-cache failed translations.
  translations.set(key, {
    mtimeMs,
    virtualCode,
    primed: false,
    copy,
    optionsKey,
  });
  return virtualCode;
}

// A parser that builds its own TypeScript programs for `.svelte` files. It
// serves `X.svelte` as a virtual `X.svelte.tsx` translated by svelte2tsx, with
// event and slot types the hook does not give. TypeScript probes `X.svelte.ts`
// before `X.svelte.tsx`, so a companion would hide that translation.
const OWN_TRANSLATION_PARSER = "typescript-eslint-parser-for-extra-files";
/** Whether the script parser in `options` is `OWN_TRANSLATION_PARSER`. */
export function usesOwnTranslationParser(
  options: NormalizedParserOptions,
  lang: string | undefined,
): boolean {
  const parser = getParserForLang(lang, options.parser) as unknown;
  if (typeof parser === "string") {
    return parser.includes(OWN_TRANSLATION_PARSER);
  }
  const named = parser as { name?: unknown; meta?: { name?: unknown } };
  return (
    named.name === OWN_TRANSLATION_PARSER ||
    named.meta?.name === OWN_TRANSLATION_PARSER
  );
}

/**
 * Whether `ts.sys` is called by a program of `OWN_TRANSLATION_PARSER`.
 *
 * Its programs call the same `ts.sys` as typescript-eslint's: it passes
 * `ts.sys` to `ts.createWatchCompilerHost`, and the host calls
 * `system.fileExists(path)` with nothing that tells the hosts apart. Its
 * compiler options and the virtual `X.svelte.tsx` are not visible here, and
 * TypeScript probes `X.svelte.ts` before `X.svelte.tsx`. Its host wraps each
 * `ts.sys` call two or three frames above this file's frames, so look there.
 * Only called for `package.json`, `.svelte` and companion paths.
 */
function isCalledByOwnTranslationParser(callers = captureCallers()): boolean {
  return callers.some(
    ({ file }) =>
      file !== null && getPackageName(file) === OWN_TRANSLATION_PARSER,
  );
}

/**
 * Whether TypeScript reads a `package.json` to resolve a module. It also reads
 * one as a JSON module for `import pkg from "./package.json"`, which must see
 * the real content.
 */
function isReadForModuleResolution(): boolean {
  return captureCallers().some(({ name }) => name === "getPackageJsonInfo");
}

// The files of typescript-estree that create its `project` watch programs, in
// its versions 6 and later, and before.
const WATCH_PROGRAM_FILES = [
  "getWatchProgramsForProjects.js",
  "createWatchProgram.js",
].map((name) => path.join("typescript-estree", "dist", "create-program", name));

/** The folder of the copy of typescript-estree whose watch program calls `ts.sys`, or `null`. */
function getWatchProgramCopy(callers: Caller[]): string | null {
  for (const { file } of callers) {
    if (file === null) continue;
    for (const watchProgramFile of WATCH_PROGRAM_FILES) {
      if (file.endsWith(watchProgramFile)) {
        return `${file.slice(0, -watchProgramFile.length)}typescript-estree`;
      }
    }
  }
  return null;
}

/**
 * The copies of typescript-estree, other than `ownCopy`, whose watch programs
 * read an older code of the companion of `sveltePath`, with the tsconfig files
 * they have read. They are then counted as told about `code`.
 *
 * A component linted with one copy of `@typescript-eslint/parser` only tells
 * the watch programs of its own copy. Another copy, such as the one of an app
 * that imports a component of a library, keeps the old code.
 */
export function getWatchProgramCopiesToRefresh(
  sveltePath: string,
  code: string,
  ownCopy: string | null,
): { copy: string; configs: string[] }[] {
  const reads = watchProgramReads.get(fileKey(sveltePath));
  if (!reads) return [];
  const copies: { copy: string; configs: string[] }[] = [];
  for (const [copy, read] of reads) {
    if (read === code || copy === ownCopy) continue;
    reads.set(copy, code);
    copies.push({ copy, configs: [...(watchProgramConfigs.get(copy) ?? [])] });
  }
  return copies;
}

const parserCopies = new WeakMap<object, string | null>();

/** The folder of the copy of typescript-estree that `parser` uses, or `null` when unknown. */
export function getTypeScriptEstreeCopy(parser: unknown): string | null {
  if (!parser || typeof parser !== "object") return null;
  const known = parserCopies.get(parser);
  if (known !== undefined) return known;
  let copy: string | null = null;
  // The parser of `typescript-eslint` is a new object with the same function.
  const parseForESLint = (parser as { parseForESLint?: unknown })
    .parseForESLint;
  const cache = createRequire(import.meta.url).cache ?? {};
  for (const [file, cached] of Object.entries(cache)) {
    const exports: unknown = cached?.exports;
    if (
      exports !== parser &&
      (typeof parseForESLint !== "function" ||
        (exports as { parseForESLint?: unknown } | undefined)
          ?.parseForESLint !== parseForESLint)
    ) {
      continue;
    }
    try {
      const entry = createRequire(file).resolve(
        "@typescript-eslint/typescript-estree",
      );
      const folder = `${path.sep}typescript-estree${path.sep}`;
      copy = entry.slice(0, entry.lastIndexOf(folder) + folder.length - 1);
    } catch {
      // Not typescript-eslint's parser.
    }
    break;
  }
  parserCopies.set(parser, copy);
  return copy;
}

/** Remember what a watch program of a copy of typescript-estree has read. */
function recordWatchProgramRead(
  filePath: string,
  callers: Caller[],
  companionCode: string | null,
): void {
  const copy = getWatchProgramCopy(callers);
  if (copy === null) return;
  if (companionCode === null) {
    const configs = watchProgramConfigs.get(copy);
    if (configs) configs.add(filePath);
    else watchProgramConfigs.set(copy, new Set([filePath]));
    return;
  }
  const key = fileKey(filePath.slice(0, -".ts".length));
  const reads = watchProgramReads.get(key);
  if (reads) reads.set(copy, companionCode);
  else watchProgramReads.set(key, new Map([[copy, companionCode]]));
}

// A frame without `Error.prepareStackTrace`: `at fn (file:1:2)` or `at file:1:2`.
const STACK_FRAME = /\bat (?:async )?(?:(\S+) \()?([^()]+):\d+:\d+\)?$/u;

interface Caller {
  file: string | null;
  /** The function name, without the class name. */
  name: string | null;
}

// The frames to read: this file's frames and the callers above them.
const CALLER_FRAMES = 20;

/** The current stack, with room for the callers above this file's frames. */
function captureCallers(): Caller[] {
  // Node.js 22.9 and later. It changes no global setting, and works with
  // `--frozen-intrinsics` too. Read here, not at import, for browser builds.
  // eslint-disable-next-line n/no-unsupported-features/node-builtins -- checked below, with a fallback
  const { getCallSites } = util as {
    getCallSites?: (
      frameCount: number,
      options: { sourceMap: boolean },
    ) => { scriptName: string; functionName: string }[];
  };
  if (typeof getCallSites === "function") {
    try {
      return getCallSites(CALLER_FRAMES, { sourceMap: false }).map(
        ({ scriptName, functionName }) => ({
          file: scriptName || null,
          name: functionName || null,
        }),
      );
    } catch {
      // Fall back to the stack below.
    }
  }
  const { stackTraceLimit } = Error;
  // eslint-disable-next-line @typescript-eslint/unbound-method -- only put back
  const prepareStackTrace = Error.prepareStackTrace;
  let changed = false;
  try {
    Error.stackTraceLimit = CALLER_FRAMES;
    changed = true;
  } catch {
    // `--frozen-intrinsics` makes it read-only. The default limit of 10 still
    // reaches that parser's frames.
  }
  let structured = false;
  try {
    // Do not depend on the format of the stack, which others can change.
    Error.prepareStackTrace = (_error, callSites) => callSites;
    structured = true;
  } catch {
    // Read-only too.
  }
  const stack: unknown = new Error().stack;
  if (structured) Error.prepareStackTrace = prepareStackTrace;
  if (changed) Error.stackTraceLimit = stackTraceLimit;
  if (Array.isArray(stack)) {
    return (stack as NodeJS.CallSite[]).map((callSite) => ({
      file: callSite.getFileName() ?? null,
      name: callSite.getFunctionName() ?? null,
    }));
  }
  if (typeof stack !== "string") return [];
  return stack.split("\n").flatMap((frame) => {
    const match = STACK_FRAME.exec(frame);
    return match
      ? [{ file: match[2], name: match[1]?.split(".").pop() ?? null }]
      : [];
  });
}

const packageNames = new Map<string, string | null>();

/**
 * The name of the package that holds `file`, a path or a `file:` URL. The
 * folder name is not enough: an npm alias installs a package under any name.
 */
function getPackageName(file: string): string | null {
  let name = packageNames.get(file);
  if (name !== undefined) return name;
  name = null;
  const filePath = file.startsWith("file:") ? fileURLToPath(file) : file;
  if (path.isAbsolute(filePath)) {
    let dir = path.dirname(filePath);
    for (;;) {
      name = readPackageName(path.join(dir, "package.json"));
      const parent = path.dirname(dir);
      if (name !== null || parent === dir) break;
      dir = parent;
    }
  }
  packageNames.set(file, name);
  return name;
}

function readPackageName(packageJsonPath: string): string | null {
  const text = readUtf8(packageJsonPath);
  if (text === null) return null;
  try {
    const packageJson: unknown = JSON.parse(text);
    // A nested `{ "type": "commonjs" }` has no name.
    return isRecord(packageJson) && typeof packageJson.name === "string"
      ? packageJson.name
      : null;
  } catch {
    return null;
  }
}

/** The virtual code to serve for a probed `X.svelte.ts` path, or `null` to fall through. */
function getServedCompanion(
  companionPath: string,
  callers = captureCallers(),
): string | null {
  if (!isCalledByOwnTranslationParser(callers)) {
    return translateCompanion(companionPath);
  }
  // A real module still hides the component from that parser's `X.svelte.tsx`.
  if (realFileExists(companionPath)) {
    warnCompanionConflict(companionPath, companionPath.slice(0, -".ts".length));
  }
  return null;
}

function patchTsSys(sys: TsLike["sys"]): void {
  if (!sys || typeof sys.readFile !== "function") return;
  if (patchedSysObjects.has(sys)) return;
  patchedSysObjects.add(sys);
  if (typeof sys.useCaseSensitiveFileNames === "boolean") {
    state.tsCaseSensitiveFileNames ??= sys.useCaseSensitiveFileNames;
  }
  state.patchAppliedCount++;

  const originalReadFile = sys.readFile.bind(sys);
  sys.readFile = (filePath: string, encoding?: string) => {
    if (typeof filePath === "string") {
      // `X.svelte` is the component being linted; the `X.svelte.ts` companion is
      // what module resolution probes for an imported component.
      if (filePath.endsWith(".svelte")) {
        // Also counted when left to `OWN_TRANSLATION_PARSER`: TypeScript does
        // reach the hook, which is what the exit-time check asks.
        state.svelteReadFileCount++;
        if (isCalledByOwnTranslationParser()) {
          return readForOwnTranslation(filePath, () =>
            originalReadFile(filePath, encoding),
          );
        }
        const virtual = translateOnDemand(filePath);
        if (virtual !== null) return virtual;
      } else if (filePath.endsWith(SVELTE_COMPANION_SUFFIX)) {
        const callers = captureCallers();
        const virtual = getServedCompanion(filePath, callers);
        if (virtual !== null) {
          recordWatchProgramRead(filePath, callers, virtual);
          state.svelteReadFileCount++;
          recordServedCode(
            servedCompanions,
            fileKey(filePath.slice(0, -".ts".length)),
            virtual,
          );
          return virtual;
        }
      } else if (TSCONFIG_FILE.test(path.basename(filePath))) {
        recordWatchProgramRead(filePath, captureCallers(), null);
      } else if (path.basename(filePath) === "package.json") {
        const packageJsonText = originalReadFile(filePath, encoding);
        return packageJsonText === undefined || !isReadForModuleResolution()
          ? packageJsonText
          : redirectSvelteSubpathTargets(packageJsonText, () =>
              isCalledByOwnTranslationParser()
                ? OWN_TRANSLATION_FALLBACKS
                : COMPANION_FALLBACKS,
            );
      }
    }
    return originalReadFile(filePath, encoding);
  };

  // Claim the companion exists so module resolution reaches the `readFile`
  // above; otherwise resolution fails and falls back to the ambient module.
  if (typeof sys.fileExists === "function") {
    const originalFileExists = sys.fileExists.bind(sys);
    sys.fileExists = (filePath: string) => {
      if (
        typeof filePath !== "string" ||
        !filePath.endsWith(SVELTE_COMPANION_SUFFIX)
      ) {
        return originalFileExists(filePath);
      }
      const callers = captureCallers();
      if (getServedCompanion(filePath, callers) !== null) return true;
      const exists = originalFileExists(filePath);
      if (!exists && !isCalledByOwnTranslationParser(callers)) {
        recordMissingCompanion(filePath);
      }
      return exists;
    };
  }

  // A virtual companion is not on disk, so the real `realpath` returns it
  // unchanged, e.g. still under a workspace symlink in `node_modules`. Resolve
  // it through its `X.svelte` instead, so the program holds the same path that
  // ESLint lints and the hook caches.
  if (typeof sys.realpath === "function") {
    const originalRealpath = sys.realpath.bind(sys);
    sys.realpath = (filePath: string) => {
      // The same for the virtual `X.svelte.tsx` of `OWN_TRANSLATION_PARSER`.
      const extension =
        typeof filePath !== "string"
          ? null
          : filePath.endsWith(SVELTE_COMPANION_SUFFIX)
            ? ".ts"
            : filePath.endsWith(".svelte.tsx")
              ? ".tsx"
              : null;
      if (extension !== null && !realFileExists(filePath)) {
        const sveltePath = filePath.slice(0, -extension.length);
        if (realFileExists(sveltePath)) {
          return `${originalRealpath(sveltePath)}${extension}`;
        }
      }
      return originalRealpath(filePath);
    };
  }
}

function patchProjectService(proto: ProjectServiceLike | undefined): void {
  if (!proto || typeof proto.openClientFile !== "function") return;
  if (patchedProjectServicePrototypes.has(proto)) return;
  patchedProjectServicePrototypes.add(proto);

  const originalOpenClientFile = proto.openClientFile;
  proto.openClientFile = function (
    this: ProjectServiceLike,
    ...args: unknown[]
  ) {
    if (!state.knownProjectServices.has(this)) {
      state.knownProjectServices.add(this);
      projectServices.add(new WeakRef(this));
    }
    return originalOpenClientFile.apply(this, args);
  };
}

// Packages that load the TypeScript that typescript-eslint runs on.
const TYPESCRIPT_USERS = [
  "typescript-eslint",
  "@typescript-eslint/parser",
  "@typescript-eslint/typescript-estree",
  "@typescript-eslint/project-service",
];

/**
 * Load and patch every copy of TypeScript that typescript-eslint may use,
 * before the first file is parsed. The newest copy is not enough: the
 * linter, the cwd and typescript-eslint can each reach a different one, and a
 * copy patched only at the first `.svelte` parse misses the `.ts` files
 * parsed before it.
 */
function loadAndPatchTypeScripts(): void {
  const copies = loadModuleCopies<TsLike>("typescript", TYPESCRIPT_USERS);
  if (copies.length === 0) {
    warn(
      "failed to load 'typescript' from the project. The hook has nothing to patch.",
    );
  }
  // Project services use this entry point, with its own `sys` before TypeScript 5.3.
  copies.push(
    ...loadModuleCopies<TsLike>(
      "typescript/lib/tsserverlibrary",
      TYPESCRIPT_USERS,
      "@typescript-eslint/project-service",
    ),
  );
  // The path of a linked copy may not have a `typescript` folder, so do not
  // leave these to `patchAllLoadedTypeScripts`.
  for (const copy of copies) {
    patchTsSys(copy?.sys);
    patchProjectService(copy?.server?.ProjectService?.prototype);
  }
}

/** Patch every `typescript.js` and `tsserverlibrary.js` already in `require.cache`. */
function patchAllLoadedTypeScripts(): void {
  const cache = createRequire(import.meta.url).cache as
    Record<string, { exports?: TsLike } | undefined> | undefined;
  if (!cache) return;
  for (const [resolvedPath, mod] of Object.entries(cache)) {
    if (
      resolvedPath.includes(`${path.sep}typescript${path.sep}`) &&
      (resolvedPath.endsWith(`${path.sep}typescript.js`) ||
        resolvedPath.endsWith(`${path.sep}tsserverlibrary.js`))
    ) {
      patchTsSys(mod?.exports?.sys);
      patchProjectService(mod?.exports?.server?.ProjectService?.prototype);
    }
  }
}

/** Idempotent. No-op when `SVELTE_ESLINT_PARSER_EXPERIMENTAL_TS_SYS_HOOK=0`. */
export function installTsSysHook(): void {
  if (installedHere) return;
  // eslint-disable-next-line no-process-env -- intentional opt-out gate
  const value = process.env[ENV_FLAG];
  if (value === "0") return;
  installedHere = true;
  verbose = value === "1";
  if (
    value !== undefined &&
    value !== "" &&
    value !== "1" &&
    !state.installed &&
    isMainThread
  ) {
    // Only someone who set the variable sees this, and a typo such as `false`
    // should not silently keep the hook on. Once per process: ESLint's
    // `--concurrency` workers load the parser too.
    writeWarning(
      `ignoring ${ENV_FLAG}=${JSON.stringify(value)}. Use 0 to turn the ` +
        "hook off or 1 to show its warnings. The hook stays on.",
    );
  }

  // This copy can reach a TypeScript that another copy does not.
  loadAndPatchTypeScripts();
  patchAllLoadedTypeScripts();
  // Arm a one-shot rescan; see `rememberParserOptions`.
  needsParseTimeRescan = true;
  useThisCopyFirst();
  // This copy may translate a component that the others could not.
  for (const [key, entry] of translations) {
    if (!entry.primed && entry.virtualCode === null) translations.delete(key);
  }
  // Another copy has installed the rest.
  if (state.installed) return;
  state.installed = true;

  if (!verbose) return;

  // End-of-run check: if .svelte files were linted but the patched readFile
  // was never hit for any of them, the hook silently did nothing.
  process.on("exit", () => {
    if (state.primeStoredCount > 0 && state.svelteReadFileCount === 0) {
      warn(
        "ts.sys.readFile was never called for a .svelte path even though " +
          `${state.primeStoredCount} .svelte file(s) were parsed. Likely causes: ` +
          "parserOptions.extraFileExtensions missing '.svelte', " +
          "typescript-eslint not running type-aware lint, " +
          "or the TS instance it uses was not in CJS require.cache " +
          "(e.g. ESM-loaded).",
      );
    } else if (state.patchAppliedCount === 0) {
      warn(
        "no `typescript.js` was found in CJS require.cache, so nothing was " +
          "patched. The TS instance used by typescript-eslint may be " +
          "ESM-loaded or otherwise outside the cache.",
      );
    }
  });
}

/** Test seam. The `ts.sys` patches themselves are intentionally permanent. */
export function _resetTranslationCacheForTesting(): void {
  translations.clear();
  servedCompanions.clear();
  ownTranslationReads.clear();
  ownLintedSources.clear();
  watchProgramReads.clear();
  watchProgramConfigs.clear();
  state.ownReadsIgnoredKey = null;
  projectServices.clear();
  state.knownProjectServices = new WeakSet();
  for (const copy of state.copies) copy.activeParserOptions = null;
  thisCopy.activeParserOptions = null;
  fallbackParserOptions = undefined;
  needsParseTimeRescan = false;
  // Re-arm the once-per-process warning so tests don't depend on suite order.
  state.companionConflictWarned = false;
}

/** Test seam: print warnings as with `SVELTE_ESLINT_PARSER_EXPERIMENTAL_TS_SYS_HOOK=1`. Returns the previous value. */
export function _setVerboseForTesting(value: boolean): boolean {
  const previous = verbose;
  verbose = value;
  return previous;
}

/** Test seam: patch a caller-supplied `sys` instead of the require.cache ones. */
export function _patchTsSysForTesting(sys: TsLike["sys"]): void {
  patchTsSys(sys);
}
