import { quote } from "@fleetfizz/remote";

/** Variants can share a build even when their Install Commands differ. */
export const buildKey = (url: string, commit: string, command: string) =>
  JSON.stringify([url, commit, command]);

/** Fetch the planned commit even when the Starting Machine isn't a target.
 * Only the fetch sees the Lent Token. */
export const repoBuild = (url: string, commit: string, command: string) => ({
  key: buildKey(url, commit, command),
  run: [
    "git init -q source",
    "cd source",
    `git remote add origin ${quote(url)}`,
    `ff_git fetch --quiet --depth=1 origin ${quote(commit)}`,
    `git checkout --quiet --detach ${quote(commit)}`,
    "unset ff_token",
    `"\${SHELL:-/bin/sh}" -lc ${quote(command)} </dev/null`,
    `test "$(git rev-parse HEAD)" = ${quote(commit)}`,
  ].join("\n"),
});
