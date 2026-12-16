import type { TrackedRepo } from "@fleetfizz/config";
import { quote, quotePath } from "@fleetfizz/remote";

type MacApp = NonNullable<TrackedRepo["macApp"]>;

/** Machine-specific Install Commands and destination directories don't change the build. */
export const buildKey = (origin: string, commit: string, app: MacApp) =>
  JSON.stringify([origin, commit, app.build, app.bundleId, app.teamId]);

/** Fetch the planned commit even when the Starting Machine isn't a target. */
export const buildApp = (url: string, commit: string, app: MacApp) =>
  [
    'test "$(uname -s)" = Darwin || { echo "macApp requires a Mac to build"; exit 1; }',
    "git init -q source",
    "cd source",
    `git remote add origin ${quote(url)}`,
    `ff_git fetch --quiet --depth=1 origin ${quote(commit)}`,
    `git checkout --quiet --detach ${quote(commit)}`,
    "unset ff_token",
    `"\${SHELL:-/bin/sh}" -lc ${quote(app.build)} </dev/null`,
    `test "$(git rev-parse HEAD)" = ${quote(commit)}`,
  ].join("\n");

/** Verify in a sibling directory before changing the installed app. Keep the
 * backup if even restoring the old name fails. */
export const installApp = (app: MacApp, command: string, commit: string) => {
  const requirement = `=anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "${app.teamId}" and identifier "${app.bundleId}"`;
  return [
    "(",
    "set -e",
    `ff_dest=${quotePath(app.destination)}`,
    'test "$(uname -s)" = Darwin && test "$(uname -m)" = "$ff_arch" || { echo "incompatible Mac"; exit 1; }',
    'test "$(ff_sha < "$ff_zip")" = "$ff_digest" || { echo "app ZIP checksum mismatch"; exit 1; }',
    'ff_stage=$(mktemp -d "$(dirname "$ff_dest")/.fleetfizz.XXXXXXXX")',
    'ff_old="$ff_stage/previous"',
    "ff_cleanup() {",
    '  if [ -d "$ff_old" ] && [ ! -e "$ff_dest" ]; then mv "$ff_old" "$ff_dest"; fi',
    '  if [ -d "$ff_old" ]; then echo "Previous app saved at $ff_old"; else rm -rf "$ff_stage"; fi',
    "}",
    "trap ff_cleanup EXIT",
    'ditto -x -k "$ff_zip" "$ff_stage/new"',
    'ff_app="$ff_stage/new/$(basename "$ff_dest")"',
    'test -d "$ff_app" && test ! -L "$ff_app" || { echo "missing app in ZIP"; exit 1; }',
    'codesign --verify --deep --strict "$ff_app"',
    `codesign --verify -R ${quote(requirement)} "$ff_app"`,
    `test "$(plutil -extract CFBundleIdentifier raw "$ff_app/Contents/Info.plist")" = ${quote(app.bundleId)} || { echo "unexpected bundle identifier"; exit 1; }`,
    'ff_exe=$(plutil -extract CFBundleExecutable raw "$ff_app/Contents/Info.plist")',
    'lipo "$ff_app/Contents/MacOS/$ff_exe" -verify_arch "$ff_arch" || { echo "app does not support $ff_arch"; exit 1; }',
    'test ! -L "$ff_dest" || { echo "destination is a symlink"; exit 1; }',
    'if [ -e "$ff_dest" ]; then',
    `  test "$(plutil -extract CFBundleIdentifier raw "$ff_dest/Contents/Info.plist")" = ${quote(app.bundleId)} || { echo "unexpected installed app"; exit 1; }`,
    "fi",
    command,
    `test "$(git -C "$ff_d" rev-parse HEAD)" = ${quote(commit)}`,
    'if [ -d "$ff_dest" ]; then mv "$ff_dest" "$ff_old"; fi',
    'mv "$ff_app" "$ff_dest"',
    'rm -rf "$ff_old"',
    ")",
  ];
};
