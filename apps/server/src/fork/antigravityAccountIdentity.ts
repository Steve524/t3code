import * as NodeCrypto from "node:crypto";
import type { ServerProviderUsageLimits } from "@t3tools/contracts";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const decodeIdentity = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ id_token_email: Schema.String })),
);

function normalizedEmail(value: string): string | undefined {
  const email = value.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : undefined;
}

export function nativeAntigravityAccountEmail(stdout: string): string | undefined {
  const match = /^Signed in as ([^\s@]+@[^\s@]+) \(Google OAuth\)\.?$/m.exec(stdout);
  return normalizedEmail(match?.[1] ?? "");
}

const readNativeEmail = Effect.fn("readNativeAntigravityAccountEmail")(function* (input: {
  readonly executablePath: string;
  readonly environment: NodeJS.ProcessEnv;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const resolved = yield* resolveSpawnCommand(input.executablePath, ["login", "--status"], {
    env: input.environment,
  });
  const child = yield* spawner.spawn(
    ChildProcess.make(resolved.command, resolved.args, {
      env: input.environment,
      extendEnv: false,
      shell: resolved.shell,
      stdin: "ignore",
    }),
  );
  const [stdout, , exitCode] = yield* Effect.all(
    [
      collectUint8StreamText({ stream: child.stdout, maxBytes: 16 * 1024 }),
      collectUint8StreamText({ stream: child.stderr, maxBytes: 16 * 1024 }),
      child.exitCode,
    ],
    { concurrency: "unbounded" },
  );
  return Number(exitCode) === 0 ? nativeAntigravityAccountEmail(stdout.text) : undefined;
});

/** File-backed reads use their private copy; native reads ask agy so macOS Keychain wins over stale files. */
export const withAntigravityAccountIdentity = Effect.fn("withAntigravityAccountIdentity")(
  function* (
    limits: ServerProviderUsageLimits,
    input: {
      readonly tokenPath?: string | undefined;
      readonly environment: NodeJS.ProcessEnv;
      readonly executablePath: string;
    },
  ) {
    if (limits.unavailable || limits.windows.length === 0) return limits;
    let email: string | undefined;
    if (input.tokenPath !== undefined) {
      const fs = yield* FileSystem.FileSystem;
      const content = yield* fs.readFileString(input.tokenPath).pipe(Effect.option);
      if (Option.isNone(content)) return limits;
      const identity = decodeIdentity(content.value);
      if (Option.isSome(identity)) email = normalizedEmail(identity.value.id_token_email);
    } else {
      email = yield* readNativeEmail(input).pipe(
        Effect.scoped,
        Effect.timeout("5 seconds"),
        Effect.catch(() => Effect.succeed(undefined)),
      );
    }
    if (!email) return limits;
    return {
      ...limits,
      credentialFingerprint: NodeCrypto.createHash("sha256")
        .update(`antigravity:account:${email}`)
        .digest("hex"),
    };
  },
);
