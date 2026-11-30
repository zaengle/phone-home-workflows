# Phone Home workflows

This repository holds the reusable GitHub Actions workflows that sites monitored by Phone Home call, and the site verification runner those workflows use.

- `.github/workflows/site-verification.yml` captures a baseline of a site before a deploy and compares the site against it afterwards.
- `.github/workflows/remediate.yml` applies a security patch to a site on a branch, deploys it to staging, verifies it, and opens a pull request.
- `tools/site-verification/` is the runner. Its README explains how a run works.

The runner reads what to check from the site's [Phone Home plugin](https://github.com/zaengle/craft-phonehome), which stays in its own repository.

## Using the workflows

A site calls the workflows from its own repository, pinned to a release tag:

```yaml
uses: zaengle/phone-home-workflows/.github/workflows/remediate.yml@1.0.0
```

Copy the callers in `tools/site-verification/examples/` to start. Always pin a release tag, never a branch or a commit.

## Development

The runner's tests and the workflow lint run in CI on every pull request. To run the tests locally:

```bash
cd tools/site-verification
npm ci
npx playwright install chromium
npx playwright test -c playwright.unit.config.ts
```

## Releasing

1. Update `version` in `package.json` and add an entry to `CHANGELOG.md`.
2. Update the tag in `tools/site-verification/examples/`, which the tests require to match the release.
3. Merge to `main`, then tag the merge commit with the bare version, such as `1.0.1`.

The runner reports the version in `package.json` in its User-Agent, so the two must match.

## History

The workflows and the runner were moved here from `zaengle/craft-phonehome` after its 1.9.0 release, with their history. Plugin releases up to and including 1.9.0 still carry their own copies of the workflows, and those keep working for sites pinned to them until each site moves to this repository.
