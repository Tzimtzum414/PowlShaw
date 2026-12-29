import { spawnSync } from "node:child_process";

// Vercel skips on exit 0. Compare the whole push with the last successful build,
// including shared packages, lockfiles, migrations and the revocation worker.
const { VERCEL_GIT_PREVIOUS_SHA: previous, VERCEL_GIT_COMMIT_SHA: current } = process.env;
process.exitCode = 1;
if (previous && current && previous !== current && /^[0-9a-f]{40}$/i.test(previous)) {
  const diff = spawnSync("git", [
    "diff",
    "--quiet",
    "--no-renames",
    previous,
    "HEAD",
    "--",
    ":/",
    ":(top,exclude)apps/client/**",
    ":(top,exclude)docs/**",
  ]);
  // Missing history (shallow clones), CLI uploads and git failures must still build.
  if (diff.status === 0) process.exitCode = 0;
}
