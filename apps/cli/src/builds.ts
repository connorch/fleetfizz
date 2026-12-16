// Build after Questions and before parallel Apply. ZIPs stay on disk for the
// Ship's lifetime; neither their contents nor the Lent Token enter argv.
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import type { MachinePlan, Step } from "@fleetfizz/core";
import { gitFn, preludeFor, quote, runScript, type Target } from "@fleetfizz/remote";

type Build = NonNullable<Step["build"]>;
type Result = { path: string; digest: string } | { error: string };

export const buildsFor = (plans: ReadonlyArray<MachinePlan>) => {
  const builds = new Map<string, Build>();
  for (const plan of plans)
    for (const provider of plan.providers)
      for (const step of provider.steps) if (step.build) builds.set(step.build.key, step.build);
  return builds;
};

export const buildOnce = Effect.fn("buildOnce")(function* (
  builds: ReadonlyMap<string, Build>,
  name: string,
  init: string | undefined,
  token: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const results = new Map<string, Result>();
  for (const [key, build] of builds) {
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "fleetfizz-build-" });
    const path = `${dir}/app.zip`;
    const script = [
      preludeFor(init),
      gitFn,
      "set -e",
      "IFS= read -r ff_token",
      `cd ${quote(dir)}`,
      `export FLEETFIZZ_APP_ZIP=${quote(path)}`,
      build.run,
      'test -s "$FLEETFIZZ_APP_ZIP" && test ! -L "$FLEETFIZZ_APP_ZIP" || { echo "expected an app ZIP"; exit 1; }',
      // Build output need not end with a newline.
      `printf '\\nff-built %s\\n' "$(ff_sha < "$FLEETFIZZ_APP_ZIP")"`,
    ].join("\n");
    let result: Result = { error: "app build failed (see Ship Log)" };
    const code = yield* runScript({ name, local: true }, script, [token ?? ""], (line) => {
      const match = /^ff-built ([a-f0-9]{64})$/.exec(line);
      if (match?.[1]) result = { path, digest: match[1] };
      return Effect.logDebug(line);
    }).pipe(Effect.catch((e) => Effect.logError(e.message).pipe(Effect.as(1))));
    results.set(key, code === 0 ? result : { error: "app build failed (see Ship Log)" });
  }
  return results;
});

/** SSH can return zero on failure. Only accept the receiver's completion marker.
 * The install Step rehashes the file before extracting it, also on the Starting Machine. */
const transfer = Effect.fn("transfer")(function* (target: Target, file: string) {
  const fs = yield* FileSystem.FileSystem;
  let path: string | undefined;
  const code = yield* runScript(
    target,
    [
      "set -e",
      "ff_file=$(mktemp /tmp/fleetfizz.XXXXXXXXXX)",
      `trap 'rm -f "$ff_file"' EXIT`,
      'cat > "$ff_file"',
      `printf '\\nff-received %s\\n' "$ff_file"`,
      "trap - EXIT",
    ].join("\n"),
    fs.stream(file),
    (line) => {
      const match = /^ff-received (\/tmp\/fleetfizz\.[A-Za-z0-9]{10})$/.exec(line);
      if (match) path = match[1];
      return match || !line ? Effect.void : Effect.logDebug(`> ${line}`);
    },
  ).pipe(Effect.catch((e) => Effect.logError(e.message).pipe(Effect.as(1))));
  if (!path) return;
  const cleanup = `rm -f ${quote(path)}`;
  yield* Effect.addFinalizer(() =>
    runScript(target, cleanup, [], () => Effect.void).pipe(Effect.ignore),
  );
  return code === 0 ? path : undefined;
});

export const prepareBuilds = Effect.fn("prepareBuilds")(function* (
  plan: MachinePlan,
  target: Target,
  results: ReadonlyMap<string, Result>,
) {
  if (!results.size) return plan;
  const paths = new Map<string, string | undefined>();
  for (const key of buildsFor([plan]).keys()) {
    const result = results.get(key);
    if (result && "path" in result)
      paths.set(key, target.local ? result.path : yield* transfer(target, result.path));
  }
  const prepare = (step: Step): Step => {
    if (!step.build) return step;
    const result = results.get(step.build.key);
    const path = paths.get(step.build.key);
    if (!result || "error" in result || !path) {
      const reason = result && "error" in result ? result.error : "app transfer failed";
      return { ...step, run: [`echo ${quote(reason)}; false`] };
    }
    return {
      ...step,
      run: [`ff_zip=${quote(path)}; ff_digest=${result.digest}`, ...step.run],
    };
  };
  return {
    ...plan,
    providers: plan.providers.map((provider) => ({
      ...provider,
      steps: provider.steps.map(prepare),
    })),
  };
});
