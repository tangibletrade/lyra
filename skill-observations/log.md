# Skill Observation Log

Observations captured during task-oriented work.

**Status key:** OPEN = not yet actioned | ACTIONED = skill updated/created | DECLINED = user decided not to pursue

---

## Lyra build session (2026-07)

### Observation 1: Re-verify security-critical subagent work independently

**Date:** 2026-07-06
**Session context:** Orchestrating an autonomous multi-wave build of Lyra (self-hosted AI video editor) via Opus subagents; building multi-tenant auth + data isolation.
**Skill:** New skill candidate: orchestrating-verified-subagent-builds
**Type:** open-source
**Phase/Area:** Verification of delegated work

**Issue:** Subagents reported passing tests (isolation 31/31, H2 11/11). For security-critical waves (auth, per-user data isolation), the orchestrator re-ran the acceptance tests ITSELF rather than trusting the subagent's self-report. This caught nothing broken here, but the discipline is what makes the "all green" claim trustworthy — and a broken H2 test harness (bare-node import of tsx-only modules) WAS found, proving self-reports can hide real gaps.
**Suggested improvement:** Codify: for any delegated work where a false "it works" is expensive (auth, payments, data isolation, deletes, deploys), the orchestrator must independently execute the acceptance test before committing, never rely on the subagent's PASS table alone.
**Principle:** Delegation does not transfer accountability for verification. When the cost of a false positive is high, the orchestrator re-runs the proof itself. Subagent self-reports are a signal, not the verification.

### Observation 2: User values speed-optimized architecture calls, flag over-engineering early

**Date:** 2026-07-06
**Session context:** Building custom email/password auth from scratch when the user wanted fast friends-hosting.
**Skill:** New skill candidate: orchestrating-verified-subagent-builds
**Type:** internal
**Phase/Area:** Load-bearing architecture decisions

**Issue:** Orchestrator built custom email/password+sessions+invite auth from scratch. User (a velocity-focused solo founder per their CLAUDE.md) pushed back: "Isn't it easier to setup google auth? why are you not thinking in terms of speed?" The faster/simpler path (managed OAuth) was the right MVP call and should have been proposed first with the tradeoff.
**Suggested improvement:** Before building any load-bearing subsystem (auth, billing, infra), lead with the fastest proven-tool option + the tradeoff in 2-3 sentences, per the user's global CLAUDE.md ("prefer boring proven tools", "offer the 80/20 version"). Read the user's global CLAUDE.md at session start to calibrate the speed/completeness bias.
**Principle:** Match build effort to the user's actual optimization target (velocity vs completeness). For a fast-shipping founder, "the managed service that ships this week" usually beats "the from-scratch version that covers every edge case." Surface that fork before building, not after.

### Observation 3: A one-command verify gate compounds in value across an autonomous multi-wave build

**Date:** 2026-07-06
**Session context:** Long autonomous Lyra build; built `scripts/verify.mjs` (npm run verify) running tsc x4 + tests + web build + isolation test as one PASS/FAIL board.
**Skill:** New skill candidate: orchestrating-verified-subagent-builds
**Type:** open-source
**Phase/Area:** Verification tooling for multi-wave orchestration

**Issue:** Across ~15 build waves the orchestrator manually re-ran the same gate sequence (4 typechecks, tests, build, isolation test) every wave — dozens of hand-typed commands. Consolidating them into `npm run verify` (with --fast) made every subsequent wave's post-build check one command, and gave subagents a single acceptance command to run. It paid for itself within the same session (Brand Kit verified in one call).
**Suggested improvement:** In an orchestration skill, recommend building a project-specific one-command verify gate EARLY (not late) when a build will span many waves — and having every subagent run it as its acceptance step. The gate also standardizes "green" so orchestrator and subagent agree on done.
**Principle:** In long multi-wave autonomous builds, invest in a single consolidated verify command early; it amortizes across every wave and becomes the shared definition of "safe to commit" for orchestrator and subagents alike.
