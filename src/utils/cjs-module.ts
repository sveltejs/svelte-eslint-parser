import path from "node:path";
import { lte } from "semver";
import { createRequire } from "node:module";

const cachedRequires: {
  fromLinter?: NodeJS.Require;
  fromCwd?: NodeJS.Require;
} = {};

/** Load the newest reachable copy of a module (linter → cwd → self). */
export function loadNewestModule<T>(module: string): T {
  const requires = [
    getRequireFromLinter(),
    getRequireFromCwd(),
    createRequire(import.meta.url),
  ];

  const versionAndGetterList: {
    version: string;
    require: NodeJS.Require;
  }[] = [];
  for (const require of requires) {
    if (!require) continue;
    try {
      const pkg = require(`${module}/package.json`);
      versionAndGetterList.push({ version: pkg.version, require });
    } catch {
      // ignore
    }
  }

  // Sort by version, newest first
  versionAndGetterList.sort((a, b) => (lte(a.version, b.version) ? 1 : -1));

  let error: Error | null = null;
  for (const { require } of versionAndGetterList) {
    try {
      return require(module);
    } catch (e) {
      error ??= e instanceof Error ? e : new Error(String(e));
    }
  }
  throw error ?? new Error(`Cannot find module '${module}'`);
}

/**
 * Load every copy of `module` that the linter, the cwd and this package
 * reach, directly or through one of `users`. A user can be a package that
 * depends on another user, e.g. `typescript-eslint` on `@typescript-eslint/parser`.
 * Each copy is loaded once. A copy that fails to load is left out.
 * With `onlyFrom`, load only the copies that this user reaches.
 */
export function loadModuleCopies<T>(
  module: string,
  users: string[],
  onlyFrom?: string,
): T[] {
  const requires: NodeJS.Require[] = [];
  const requiresOfOnlyFrom: NodeJS.Require[] = [];
  const seenRequires = new Set<string>();

  function addRequire(key: string, create: () => NodeJS.Require | null) {
    if (seenRequires.has(key)) return;
    seenRequires.add(key);
    const require = create();
    if (require) requires.push(require);
  }

  function addUser(user: string, pkgPath: string) {
    addRequire(pkgPath, () => {
      const require = createRequire(pkgPath);
      if (user === onlyFrom) requiresOfOnlyFrom.push(require);
      return require;
    });
  }

  addRequire("linter", getRequireFromLinter);
  addRequire("cwd", getRequireFromCwd);
  addRequire(import.meta.url, () => createRequire(import.meta.url));
  // A config can load a user that none of the above reaches, e.g. the
  // `typescript-eslint` of a workspace package when ESLint runs at the root.
  for (const filePath of Object.keys(
    createRequire(import.meta.url).cache ?? {},
  )) {
    for (const user of users) {
      const folder = `${path.sep}node_modules${path.sep}${user.split("/").join(path.sep)}${path.sep}`;
      const index = filePath.lastIndexOf(folder);
      if (index !== -1) {
        addUser(
          user,
          `${filePath.slice(0, index + folder.length)}package.json`,
        );
      }
    }
  }
  // `requires` grows while it is walked, so users of users are reached too.
  for (let index = 0; index < requires.length; index++) {
    for (const user of users) {
      let pkgPath: string;
      try {
        pkgPath = requires[index].resolve(`${user}/package.json`);
      } catch {
        continue;
      }
      addUser(user, pkgPath);
    }
  }

  const copies: T[] = [];
  const seenCopies = new Set<string>();
  for (const require of onlyFrom == null ? requires : requiresOfOnlyFrom) {
    try {
      const resolved = require.resolve(module);
      if (seenCopies.has(resolved)) continue;
      seenCopies.add(resolved);
      copies.push(require(resolved));
    } catch {
      // Not reachable from here, or fails to load.
    }
  }
  return copies;
}

/**
 * Get NodeJS.Require from Linter
 */
function getRequireFromLinter(): NodeJS.Require | null {
  if (cachedRequires.fromLinter) return cachedRequires.fromLinter;
  try {
    const req = createRequire(import.meta.url);
    const linterPathFromRequire = Object.keys(req.cache || {}).find(
      isLinterPath,
    );
    if (linterPathFromRequire) {
      try {
        return (cachedRequires.fromLinter = createRequire(
          linterPathFromRequire,
        ));
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
  try {
    const eslintPkgPath = getRequireFromCwd()?.resolve("eslint/package.json");
    if (!eslintPkgPath) return null;
    const relativeTo = path.join(
      path.dirname(eslintPkgPath),
      "__placeholder__.js",
    );
    return (cachedRequires.fromLinter = createRequire(relativeTo));
  } catch {
    // ignore
  }
  return null;
}

/**
 * Get NodeJS.Require from Cwd
 */
function getRequireFromCwd(): NodeJS.Require | null {
  if (cachedRequires.fromCwd) return cachedRequires.fromCwd;
  try {
    const cwd = process.cwd();
    const relativeTo = path.join(cwd, "__placeholder__.js");
    return (cachedRequires.fromCwd = createRequire(relativeTo));
  } catch {
    // ignore
  }
  return null;
}

/** Checks if given path is linter path */
function isLinterPath(p: string): boolean {
  return (
    // ESLint 6 and above
    p.includes(`eslint${path.sep}lib${path.sep}linter${path.sep}linter.js`) ||
    // ESLint 5
    p.includes(`eslint${path.sep}lib${path.sep}linter.js`)
  );
}
