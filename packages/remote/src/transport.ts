// Runs a generated script on one Machine: `tailscale ssh <name> <script>` for
// a remote Machine, `$SHELL -lc <script>` on the Starting Machine (a login
// shell, like the remote side, so PATH is the user's usual one). The script
// travels in argv and carries no secrets; secrets go on stdin, one per line,
// in a fixed order. File transfers stream raw bytes on stdin. Output is
// streamed line by line so the caller can parse markers as they arrive (ADR 0001).
import * as Effect from "effect/Effect";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

// `tailscale ssh` exits 255 when it cannot connect or the policy denies the
// login. Past that, exit codes mean nothing on macOS: the remote command's
// failure is reported as 0, so only markers count.
export const SSH_UNREACHABLE = 255;

export interface Target {
  readonly name: string;
  // The Starting Machine runs scripts locally, without ssh.
  readonly local: boolean;
}

export class SpawnError extends Schema.TaggedError<SpawnError>()("SpawnError", {
  machine: Schema.String,
  reason: Schema.String,
}) {
  override get message() {
    return `${this.machine}: could not start ${this.reason}`;
  }
}

type Input = ReadonlyArray<string> | Stream.Stream<Uint8Array, PlatformError.PlatformError>;

const command = (target: Target, script: string, input: Input) => {
  const stdin = Stream.isStream(input)
    ? input
    : Stream.encodeText(Stream.make(input.map((s) => `${s}\n`).join("")));
  // On interruption (a Check timeout) the process gets SIGTERM, then SIGKILL
  // after this, so cleanup itself cannot hang.
  const options = { stdin, stdout: "pipe", stderr: "pipe", forceKillAfter: "5 seconds" } as const;
  return target.local
    ? ChildProcess.make(process.env.SHELL ?? "/bin/sh", ["-lc", script], options)
    : ChildProcess.make("tailscale", ["ssh", target.name, script], options);
};

// Runs `script` on `target`, calling `onLine` for every output line (stdout
// and stderr interleaved), and returns the exit code.
export const runScript = Effect.fn("runScript")(function* <E, R>(
  target: Target,
  script: string,
  input: Input,
  onLine: (line: string) => Effect.Effect<void, E, R>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(command(target, script, input)).pipe(
        Effect.mapError(
          (e) =>
            new SpawnError({
              machine: target.name,
              reason: `${target.local ? "a local shell" : "tailscale ssh"}: ${e.message}`,
            }),
        ),
      );
      const [, exitCode] = yield* Effect.all(
        [
          handle.all.pipe(Stream.decodeText, Stream.splitLines, Stream.runForEach(onLine)),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return exitCode as number;
    }),
  );
});
