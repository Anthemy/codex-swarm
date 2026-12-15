## Summary

<!-- Briefly describe what this PR changes and why. -->

## Linked Issue

<!-- e.g. Fixes #123 -->

## Key Changes

-
-

## Verification

- [ ] `pnpm run typecheck`
- [ ] `pnpm run build`
- [ ] `pnpm run test:unit`
- [ ] `pnpm run test:contract`
- [ ] `pnpm run test:e2e` (optional; requires local `codex` binary)
- [ ] `pnpm run sync:protocol` (optional; when touching `src/protocol/` or `codex app-server` schemas)

## Checklist

- [ ] Updated `README.md` / `README.zh-CN.md` / `docs/architecture.md` if behavior or CLI flags changed
- [ ] Verified MCP schema descriptions and `$swarm` skill parity (`tests/unit/v052-schemas-skill.test.ts`)
- [ ] Verified no personal paths, secrets, or unrequested generated artifacts are committed
