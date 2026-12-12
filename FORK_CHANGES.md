# Fork touch points

| Upstream file                                        | Wiring                                                                                 | Reason                                                                                                                                                                                                                |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/server/src/provider/antigravityUsageLimits.ts` | Import and call `withAntigravityAccountIdentity` after a successful native quota read. | Add a stable, provider-scoped fingerprint from the saved Google account email or native `agy login --status` (including macOS Keychain) so the shared limits collector recognizes the same login across environments. |

The implementation and regression tests live under `apps/server/src/fork/`. The existing usage contract and shared grouping logic support the fingerprint; no client or wire-schema changes are needed.
