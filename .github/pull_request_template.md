## Linked Issue

<!-- Link at least one GitHub Issue with `Refs #12` so merging moves it to `In Review` (keeps it open until manually closed to `Done`). -->
<!-- Note: On PR open/update, `PR Governance` auto-populates the task summary, `type:*`/`priority:*`/`area:*` labels, and the `Tasks Moving to In Review on Merge` block (preview locally with `npm run pr:describe`). -->
<!-- For trivial chores without an issue, add the `no-issue` label to this PR. -->
Refs #

## Change Type

- [ ] Epic milestone
- [ ] User Story implementation
- [ ] Engineering / DevOps / Docs Task
- [ ] Bug Fix
- [ ] CI/CD or Documentation only (`no-issue` eligible)

## Summary of Changes

- 

## Testing & Verification Evidence

<!-- Run only the targeted test tiers relevant to your change (do not run heavy performance benchmarks unless modifying caching/concurrency/Gunicorn). -->
- [ ] `npm run test:smoke`
- [ ] `npm run test:unit`
- [ ] `npm run test:integration`
- [ ] `npm run test:frontend:fast`
- [ ] `npm --prefix frontend run build:verify`

## Mahjar Parents Engineering Checklist

- [ ] **Red-Green-Refactor TDD:** Failing test(s) added in the right tier before implementation
- [ ] **Arabic-First RTL & Mobile-First:** Preserves `dir="rtl"`, `lang="ar"`, and `>= 44x44px` touch targets
- [ ] **Free-Tier Media Policy:** No raw audio/video files stored or bundled in `backend/` or `frontend/`
- [ ] **Security & Free-Tier Budgets:** Plain-text CMS inputs sanitized, secrets in env vars only, bounded caches preserved
