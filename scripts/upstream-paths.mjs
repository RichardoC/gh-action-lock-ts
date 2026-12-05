// upstream-paths.mjs — classify changed upstream files against the port
// semantics watch list.
//
// check-upstream-refs.sh uses this to tell "upstream moved, and a file the
// library ports semantics from changed" (hard drift) apart from "upstream
// moved, but only routine churn changed" (docs, CI workflows, release
// tooling, transport plumbing) so the nightly tripwire stays quiet until a
// review is actually needed.
//
// The ignore list itself lives in research/go/UPSTREAM-PINNED.json
// (ignorePaths). Entries ending in "/" ignore a whole directory; every
// other entry is an exact file match. Anything not matched is watched.
//
// Prefer importing these functions in tests rather than shelling out; the
// CLI form exists only for check-upstream-refs.sh.

/**
 * Does `file` match one ignore entry?
 * Directory entries end with "/" and match by prefix; other entries are
 * exact file names.
 *
 * @param {string} file
 * @param {readonly string[]} ignorePaths
 * @returns {boolean}
 */
export function isIgnoredPath(file, ignorePaths) {
  for (const entry of ignorePaths) {
    if (entry.endsWith("/")) {
      if (file.startsWith(entry)) return true;
    } else if (file === entry) {
      return true;
    }
  }
  return false;
}

/**
 * Split changed upstream files into ignored churn and watched files.
 *
 * @param {readonly string[]} files
 * @param {readonly string[]} ignorePaths
 * @returns {{ ignored: string[], watched: string[] }}
 */
export function classifyFiles(files, ignorePaths) {
  const ignored = [];
  const watched = [];
  for (const file of files) {
    if (isIgnoredPath(file, ignorePaths)) ignored.push(file);
    else watched.push(file);
  }
  return { ignored, watched };
}

// CLI: node scripts/upstream-paths.mjs '{"docs/":"", ...}' file...
// Ignore list is JSON passed as the first argument (keeps the shell side
// simple); prints one "IGNORED a/b" or "WATCHED a/b" line per file and
// exits 0.
if (process.argv[1] === import.meta.filename) {
  const ignoreList = JSON.parse(process.argv[2]);
  const files = process.argv.slice(3);
  if (files.length === 0 || ignoreList.some((e) => typeof e !== "string")) {
    console.error("usage: upstream-paths.mjs <ignorePaths-json> <file>...");
    process.exit(2);
  }
  const { ignored, watched } = classifyFiles(files, ignoreList);
  for (const file of ignored) console.log(`IGNORED ${file}`);
  for (const file of watched) console.log(`WATCHED ${file}`);
}
