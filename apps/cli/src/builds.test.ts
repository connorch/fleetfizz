import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { vi } from "vite-plus/test";

import { emptyState, planMachine } from "@fleetfizz/core";
import { repos } from "@fleetfizz/providers";
import { applyScript, applyStdin, quote, runScript } from "@fleetfizz/remote";

import { buildOnce, buildsFor, prepareBuilds } from "./builds.ts";

it.effect("ships one build through local and SSH Apply, verifying files before install", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    const shim = (name: string, script: string) =>
      fs.writeFileString(`${dir}/${name}`, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    // Each login has its own HOME. Make SSH return zero even on failure, like a remote Mac.
    yield* shim("login", 'exec /bin/sh -c "$2"');
    yield* shim(
      "tailscale",
      `export HOME=${quote(dir)}/peer
       printf banner
       if [ -f "$HOME/corrupt" ]; then
         { cat; printf corrupt; } | /bin/sh -c "$3"
       else
         /bin/sh -c "$3"
       fi
       exit 0`,
    );
    const commit = "a".repeat(40);
    yield* shim(
      "git",
      `case " $* " in
      *" init "*) mkdir source ;;
      " checkout "*) echo "$4" > revision ;;
      *" rev-parse "*) echo ${commit} ;;
      *" remote get-url "*) echo https://github.com/test/demo.git ;;
    esac`,
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
    vi.stubEnv("PATH", `${dir}:/usr/bin:/bin`);
    vi.stubEnv("SHELL", `${dir}/login`);
    vi.stubEnv("XDG_CONFIG_HOME", undefined);
    vi.stubEnv("HOME", `${dir}/start`);
    const targets = [
      { name: "start", local: true, platform: "darwin" },
      { name: "peer", local: false, platform: "linux" },
    ] as const;
    const plans = targets.map(({ name, platform }) =>
      planMachine({
        providers: [repos],
        state: emptyState,
        resolved: { repos: {} },
        ctx: {
          machine: { name, platform },
          rebuild: () => false,
          answer: () => undefined,
          config: {
            version: "0.1.0",
            machines: ["start", "peer"],
            repos: {
              items: {
                demo: {
                  origin: "test/demo",
                  ref: commit,
                  build: [
                    'test -z "$FF_TOKEN"',
                    `cat revision >> ${quote(dir)}/built`,
                    'cd "$FLEETFIZZ_ARTIFACTS"',
                    'mkdir "sub dir"',
                    `printf 'binary\\000bytes' > "sub dir/tool"`,
                    'chmod +x "sub dir/tool"',
                    'ln -s "sub dir/tool" .tool',
                    "printf done",
                  ].join(" && "),
                  install: [
                    'test -x "$FLEETFIZZ_ARTIFACTS/.tool"',
                    'echo "$FLEETFIZZ_MACHINE" > "$HOME/cli"',
                    'mv "$FLEETFIZZ_ARTIFACTS/sub dir/tool" "$HOME/tool"',
                  ].join(" && "),
                  outputs: ["~/tool"],
                },
              },
            },
          },
        },
      }),
    );
    for (const target of targets)
      yield* fs.makeDirectory(`${dir}/${target.name}/.local/share/fleetfizz/clones/demo/.git`, {
        recursive: true,
      });
    const results = yield* buildOnce(buildsFor(plans), "start", undefined, "lent");
    expect(yield* fs.readFileString(`${dir}/built`)).toBe(commit + "\n");
    for (const [index, target] of targets.entries()) {
      const home = `${dir}/${target.name}`;
      const apply = Effect.gen(function* () {
        const plan = yield* prepareBuilds(plans[index]!, target, results, Effect.void);
        yield* runScript(
          target,
          applyScript(plan, "{}", undefined),
          applyStdin(undefined, "{}", "{}", plan),
          () => Effect.void,
        );
      });
      yield* apply;
      expect(yield* fs.readFileString(`${home}/cli`)).toBe(target.name + "\n");
      const data = `${home}/tool`;
      expect(yield* fs.readFileString(data)).toBe("binary\0bytes");
      const record = `${home}/.local/state/fleetfizz/records/repos/demo.json`;
      expect(yield* fs.readFileString(record)).toContain("~/tool");
      if (target.local) continue;
      yield* fs.writeFileString(data, "old");
      yield* fs.writeFileString(`${home}/corrupt`, "");
      yield* fs.remove(record);
      yield* apply;
      expect(yield* fs.readFileString(data)).toBe("old");
      expect(yield* fs.exists(record)).toBe(false);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
