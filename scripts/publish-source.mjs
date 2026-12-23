/**
 * Puts the source code that is about to be deployed into .public, which the Worker serves:
 * `source.json` and `source-text` for the pages at /source, and `source.git` for `git clone`.
 *
 * Wrangler runs this before every build. Only files that Git tracks are published, so local settings stay private,
 * and the repository has a single commit, so the history and its authors do too.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const out = join(root, ".public");
const repository = join(out, "source.git");

const git = (args, { input, env = {} } = {}) => execFileSync("git", args, { cwd: root, input, env: { ...process.env, ...env }, encoding: "utf8", maxBuffer: 1 << 28 });

const files = git(["ls-files", "-z"]).split("\0").filter((f) => f && existsSync(join(root, f))).sort();
const commit = git(["rev-parse", "HEAD"]).trim();
const date = git(["show", "-s", "--format=%cI", "HEAD"]).trim();
// What differs from the commit is what gets built, so say so.
const changed = git(["status", "--porcelain", "--untracked-files=no"]).trim() !== "";

rmSync(out, { recursive: true, force: true });
for (const f of files) {
  // `.txt`, so that a browser shows it as text, whatever it is.
  const copy = join(out, "source-text", `${f}.txt`);
  mkdirSync(dirname(copy), { recursive: true });
  copyFileSync(join(root, f), copy);
}
writeFileSync(join(out, "source.json"), JSON.stringify({ commit, changed, files }));

// The same files give the same commit, whoever builds it. Nothing of this computer's Git settings goes into it.
const who = { NAME: "FordPass MCP", EMAIL: "source@localhost", DATE: date };
const env = {
  GIT_DIR: repository, GIT_WORK_TREE: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  ...Object.fromEntries(Object.entries(who).flatMap(([k, v]) => [[`GIT_AUTHOR_${k}`, v], [`GIT_COMMITTER_${k}`, v]])),
};
git(["init", "--quiet", "--bare", "--template=", "--initial-branch=main", repository], { env: { ...env, GIT_DIR: undefined, GIT_WORK_TREE: undefined } });
git(["add", "--force", "--pathspec-from-file=-", "--pathspec-file-nul"], { env: { ...env, GIT_LITERAL_PATHSPECS: "1" }, input: files.join("\0") });
const tree = git(["write-tree"], { env }).trim();
const published = git(["commit-tree", tree, "-m", `Source of ${commit}${changed ? " with changes" : ""}`], { env }).trim();
git(["update-ref", "refs/heads/main", published], { env });
git(["repack", "-a", "-d", "-q"], { env });
// `git clone` reads this instead of asking a Git server, which there is none of.
git(["update-server-info"], { env });
for (const name of ["index", "logs"]) rmSync(join(repository, name), { recursive: true, force: true });

console.log(`Published the source of ${commit.slice(0, 7)}: ${files.length} files`);
