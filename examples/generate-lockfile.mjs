/**
 * Generate a lockfile from workflow `uses:` strings with an injected
 * resolver — the offline mock here stands in for FetchGitHubClient.
 * Run with: node examples/generate-lockfile.mjs
 */
import { resolveLockfile, serialize } from "../dist/index.js";

/** A fully mocked LockfileResolver: no network, deterministic data. */
const FAKE_TAG_COMMIT = "34e114876b0b11c390a56381ad16ebd13914f8d5";
const FAKE_NESTED_COMMIT = "59d89421af93a897026c735860bf21b6eb4f7b26";

const resolver = {
  async repoIdentity(owner) {
    return owner === "actions" ? { ownerId: 44036562, repoId: 197814629 } : { ownerId: 99, repoId: 42 };
  },
  async resolveRef(owner, _repo, ref) {
    if (owner === "actions" && ref === "v4.3.1") return { commit: FAKE_TAG_COMMIT, kind: "tag" };
    if (ref === FAKE_TAG_COMMIT) return { commit: FAKE_TAG_COMMIT, kind: "sha" };
    return undefined;
  },
  async fetchActionYml(owner, _repo, ref) {
    if (owner === "actions" && ref === "v4.3.1") {
      // A composite action wrapping one nested action.
      return [
        "name: wrapper",
        "description: example composite",
        "runs:",
        "  using: composite",
        "  steps:",
        "    - uses: actions/checkout@v4.3.1",
        "",
      ].join("\n");
    }
    return undefined; // leaf action (no action.yml)
  },
  async findTagForCommit(owner, sha) {
    return owner === "actions" && sha === FAKE_TAG_COMMIT ? "v4.3.1" : undefined;
  },
  async findBranchForCommit() {
    return undefined;
  },
};

const workflows = [
  {
    path: ".github/workflows/ci.yml",
    uses: ["actions/checkout@v4.3.1", "./.github/actions/local", "docker://alpine:3.19"],
  },
];

// Full M2 resolution: direct pins + composite transitive walk (depth 10 default,
// cycles broken with findings, workflow lists stay direct-only).
const result = await resolveLockfile(workflows, resolver);
console.log("findings: " + (result.findings.map((f) => `${f.severity}:${f.kind}`).join(", ") || "none"));
console.log("--- generated lockfile ---");
console.log(result.text);
console.log("--- end ---");

// The result is the exact object serialize() accepts; byte-deterministic:
console.log("deterministic: " + (result.text === serialize(result.lockfile)));
