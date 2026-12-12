import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { collectLimitAccounts, collectLimitPools } from "@t3tools/shared/usageLimits";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { makeAntigravityUsageProbe } from "../provider/antigravityUsageLimits.ts";
import { nativeAntigravityAccountEmail } from "./antigravityAccountIdentity.ts";

const output = JSON.stringify({
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [{ id: "gemini-weekly", window: "weekly", remaining_fraction: 0.25 }],
        },
      ],
    },
  },
});
const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

const fixture = Effect.fn("antigravityIdentityFixture")(function* (
  identity: unknown,
  nativeEmail = "native@example.com",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-antigravity-identity-" });
  const tokenPath = path.join(root, "profile", "antigravity-acp", "antigravity-oauth-token");
  yield* fs.makeDirectory(path.dirname(tokenPath), { recursive: true });
  yield* fs.writeFileString(tokenPath, JSON.stringify(identity));
  const executablePath = path.join(root, "agy");
  yield* fs.writeFileString(
    executablePath,
    `#!/bin/sh\nif [ "$1 $2" = "login --status" ]; then printf '%s\\n' ${quote("Signed in as " + nativeEmail + " (Google OAuth).")}; else printf '%s' ${quote(output)}; fi\n`,
  );
  yield* fs.chmod(executablePath, 0o755);
  const probe = yield* makeAntigravityUsageProbe({
    profileDirectory: path.join(root, "profile"),
    authMethod: "oauth-personal",
    environment: { PATH: "/usr/bin:/bin", HOME: root },
    executable: Effect.succeed({ executablePath, version: "1.5.22" }),
  });
  return { fs, tokenPath, probe, root };
});

const provider = (usageLimits: ServerProvider["usageLimits"]): ServerProvider => ({
  instanceId: ProviderInstanceId.make("antigravity"),
  driver: ProviderDriverKind.make("antigravity"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-12T06:00:00Z",
  models: [],
  slashCommands: [],
  skills: [],
  usageLimits,
});

describe("native Antigravity account identity", () => {
  it.layer(NodeServices.layer)((it) => {
    it.effect("recognizes one login on three devices while keeping a second account separate", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const reports = new Map<
          EnvironmentId,
          {
            entry: { target: { label: string } };
            serverConfig: { providers: ServerProvider[] };
          }
        >();
        for (const [index, email] of [
          "personal@example.com",
          "shared@example.com",
          " SHARED@example.com ",
          "shared@example.com",
        ].entries()) {
          const { probe, fs, tokenPath } = yield* fixture(
            {
              id_token_email: email,
              token: {
                access_token: `different-access-${index}`,
                refresh_token: `different-refresh-${index}`,
              },
            },
            email.trim(),
          );
          if (index === 3) yield* fs.remove(tokenPath);
          reports.set(EnvironmentId.make(`device-${index}`), {
            entry: { target: { label: `Device ${index}` } },
            serverConfig: { providers: [provider(yield* probe.probe)] },
          });
        }
        const accounts = collectLimitAccounts(reports);
        expect(accounts).toHaveLength(2);
        expect(accounts.map((a) => a.environments.length).sort()).toEqual([1, 3]);
        expect(
          collectLimitPools(accounts, Date.parse("2026-12-12T06:00:00Z"))[0]?.windows[0]?.members,
        ).toHaveLength(2);
        const fingerprints = [...reports.values()].map(
          (r) => r.serverConfig.providers[0]?.usageLimits?.credentialFingerprint,
        );
        expect(fingerprints[0]).not.toEqual(fingerprints[1]);
        expect(new Set(fingerprints.slice(1)).size).toBe(1);
        expect(fingerprints.every((f) => /^[a-f0-9]{64}$/.test(f ?? ""))).toBe(true);
        expect(JSON.stringify([...reports.values()])).not.toContain("example.com");
        expect(JSON.stringify([...reports.values()])).not.toContain("different-access");
      }).pipe(Effect.scoped),
    );

    it.effect("follows account switches and ignores rotating OAuth credentials", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const { fs, tokenPath, probe } = yield* fixture({
          id_token_email: "one@example.com",
          token: { access_token: "first" },
        });
        const first = yield* probe.probe;
        yield* fs.writeFileString(
          tokenPath,
          JSON.stringify({
            id_token_email: "one@example.com",
            token: { access_token: "refreshed" },
          }),
        );
        expect((yield* probe.probe).credentialFingerprint).toEqual(first.credentialFingerprint);
        yield* fs.writeFileString(
          tokenPath,
          JSON.stringify({
            id_token_email: "two@example.com",
            token: { access_token: "refreshed" },
          }),
        );
        expect((yield* probe.probe).credentialFingerprint).not.toEqual(first.credentialFingerprint);
      }).pipe(Effect.scoped),
    );

    it.effect("does not merge unknown accounts from missing or malformed identity metadata", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        for (const id_token_email of [undefined, null, 7, "", "not-an-email", "a@b@example.com"]) {
          const { probe } = yield* fixture({
            id_token_email,
            token: { access_token: "same-token" },
          });
          const reading = yield* probe.probe;
          expect(reading.windows).toHaveLength(1);
          expect(reading.credentialFingerprint).toBeUndefined();
        }
      }).pipe(Effect.scoped),
    );

    it.effect(
      "identifies native Keychain logins without a token file and never overrides a managed identity",
      () =>
        Effect.gen(function* () {
          if (yield* HostProcess.isWindows) return;
          const { fs, tokenPath, probe, root } = yield* fixture({
            id_token_email: "managed@example.com",
          });
          const path = yield* Path.Path;
          const nativeToken = path.join(
            root,
            ".gemini",
            "antigravity-cli",
            "antigravity-oauth-token",
          );
          yield* fs.makeDirectory(path.dirname(nativeToken), { recursive: true });
          yield* fs.writeFileString(
            nativeToken,
            JSON.stringify({ id_token_email: "stale-file@example.com" }),
          );
          const managed = yield* probe.probe;
          yield* fs.remove(tokenPath);
          const native = yield* probe.probe;
          const reference = yield* fixture({ id_token_email: "native@example.com" });
          expect(native.credentialFingerprint).toEqual(
            (yield* reference.probe.probe).credentialFingerprint,
          );
          expect(native.credentialFingerprint).not.toEqual(managed.credentialFingerprint);
          yield* fs.writeFileString(tokenPath, "malformed credential");
          expect((yield* probe.probe).credentialFingerprint).toBeUndefined();
        }).pipe(Effect.scoped),
    );

    it.effect("accepts only a successful Google OAuth account-status line", () =>
      Effect.sync(() => {
        expect(
          nativeAntigravityAccountEmail("Signed in as SHARED@example.com (Google OAuth).\n"),
        ).toBe("shared@example.com");
        for (const output of [
          "Please sign in",
          "failed shared@example.com",
          "Signed in as invalid (Google OAuth).",
          "Signed in as one@example.com (API key).",
          "Signed in as a@b@example.com (Google OAuth).",
        ])
          expect(nativeAntigravityAccountEmail(output)).toBeUndefined();
      }),
    );
  });
});
