import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { vi } from "vite-plus/test";

import { emptyState, planMachine } from "@fleetfizz/core";
import { repos } from "@fleetfizz/providers";
import { applyScript, applyStdin, quote, runScript } from "@fleetfizz/remote";

import { buildOnce, buildsFor, prepareBuilds } from "./builds.ts";

it.effect("ships one build through local and SSH Apply, keeping the installed app on failure", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    const shim = (name: string, script: string) =>
      fs.writeFileString(`${dir}/${name}`, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    // Each login has its own HOME. Substitute macOS tools on Linux CI and
    // make SSH return zero even on failure, like a remote Mac.
    yield* shim("login", 'exec /bin/sh -c "$2"');
    yield* shim(
      "tailscale",
      `export HOME=${quote(dir)}/peer; printf banner; /bin/sh -c "$3"; exit 0`,
    );
    yield* shim("uname", 'if [ "$1" = -m ]; then echo arm64; else echo Darwin; fi');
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
    yield* shim("ditto", 'mkdir -p "$4/Demo.app"; cp "$3" "$4/Demo.app/data"');
    yield* shim(
      "codesign",
      `if [ "$2" = -R ]; then case "$3" in
      '=anchor apple generic'*'ABCD123456'*'test.demo'*) test ! -f "$HOME/reject" ;;
      *) exit 1 ;;
    esac; fi`,
    );
    yield* shim("plutil", "echo test.demo");
    yield* shim("lipo", "exit 0");
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
    vi.stubEnv("PATH", `${dir}:/usr/bin:/bin`);
    vi.stubEnv("SHELL", `${dir}/login`);
    vi.stubEnv("XDG_CONFIG_HOME", undefined);
    vi.stubEnv("HOME", `${dir}/start`);
    const targets = [
      { name: "start", local: true },
      { name: "peer", local: false },
    ];
    const plans = targets.map(({ name }) =>
      planMachine({
        providers: [repos],
        state: emptyState,
        resolved: { repos: {} },
        ctx: {
          machine: { name, platform: "darwin" },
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
                  install: 'echo "$FLEETFIZZ_MACHINE" > "$HOME/cli"',
                  macApp: {
                    destination: "~/Demo.app",
                    teamId: "ABCD123456",
                    bundleId: "test.demo",
                    build: `test -z "$FF_TOKEN" && cat revision >> ${quote(dir)}/built && printf 'signed\\000bytes' > "$FLEETFIZZ_APP_ZIP" && printf done`,
                  },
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
      const plan = yield* prepareBuilds(plans[index]!, target, results);
      const run = runScript(
        target,
        applyScript(plan, "{}", undefined),
        applyStdin(undefined, "{}", "{}", plan),
        () => Effect.void,
      );
      yield* run;
      expect(yield* fs.readFileString(`${home}/cli`)).toBe(target.name + "\n");
      const data = `${home}/Demo.app/data`;
      expect(yield* fs.readFileString(data)).toBe("signed\0bytes");
      const record = `${home}/.local/state/fleetfizz/records/repos/demo.json`;
      expect(yield* fs.readFileString(record)).toContain("~/Demo.app");
      yield* fs.writeFileString(data, "old");
      yield* fs.writeFileString(`${home}/reject`, "");
      yield* fs.remove(record);
      yield* run;
      expect(yield* fs.readFileString(data)).toBe("old");
      expect(yield* fs.exists(record)).toBe(false);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
