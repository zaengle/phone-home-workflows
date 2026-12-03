# Phone Home workflows

This repository holds the reusable GitHub Actions workflows that sites monitored by Phone Home call, and the site verification runner those workflows use.

- `.github/workflows/site-verification.yml` captures a baseline of a site before a deploy and compares the site against it afterwards.
- `.github/workflows/remediate.yml` applies a security patch to a site on a branch, deploys it to staging, verifies it, and opens a pull request.
- `tools/site-verification/` is the runner. Its README explains how a run works.

The runner reads what to check from the site's [Phone Home plugin](https://github.com/zaengle/craft-phonehome), which stays in its own repository.

## Using the workflows

A site calls the workflows from its own repository, pinned to a release tag:

```yaml
uses: zaengle/phone-home-workflows/.github/workflows/remediate.yml@1.2.5
```

Copy the callers in `tools/site-verification/examples/` to start. Always pin a release tag, never a branch or a commit.

### Following a release line

A site can instead pin a release line, such as `@1.2`, and then picks up every `1.2.Z` release without changing its callers:

```yaml
uses: zaengle/phone-home-workflows/.github/workflows/remediate.yml@1.2
```

The `1.2` tag is moved to each new `1.2.Z` release when it is tagged, so a run started from `@1.2` runs whichever `1.2.Z` release is the newest at that moment. A new minor or major release never moves a line tag, because it may need the callers to change, so a site on `@1.2` stays on the `1.2.Z` releases until it moves its callers to the next line.

Phone Home still decides which code may collect a site token. It accepts a run from `@1.2` only when the commit the run is executing is the pinned commit of a `1.2.Z` release on its list of allowed releases, so moving the tag to a commit that is not on the list stops every run from that line rather than letting unlisted code in. A site that wants to review each release before it runs should keep pinning the exact version.

A caller that uses both halves of the verification, like `verify-on-deploy.yml`, must name the same tag in both `uses:` lines. GitHub resolves each `uses:` line to a commit when the run is created, so a run that started before the tag was moved finishes on the release it started with, and both halves of one run use the same release.

Each caller names the GitHub environment in its own repository that may act for the site, through the `environment` input. Every job that obtains a site token from Phone Home runs in that environment, so GitHub applies the environment's deployment branch rules before the job starts, and Phone Home hands the run only the token of the site that environment is linked to. Create the environments before the first run, because GitHub creates an environment a job names with no branch rules when it does not exist yet. The example callers explain how.

The caller also writes its own `verify_origin` (or `origin`) and `dashboard_origin` into its `with:` block, rather than taking them from what a dispatch sends.

## Upgrading from 1.2.4

A site moving from `1.2.4` to `1.2.5` moves the `uses:` line in its `remediate.yml` caller, and both `uses:` lines in its `verify-on-deploy.yml` caller, to `@1.2.5`. Nothing else in the callers has to change.

From `1.2.5`, the remediation commit is made through GitHub's API, which signs it, instead of being pushed with git from the runner. A repository whose branch rules require signed commits can then merge a remediation pull request with a merge commit, where before it had to squash it. The branch name, commit message and pull request title are unchanged.

## Upgrading from 1.2.3

A site moving from `1.2.3` to `1.2.4` moves the `uses:` line in its `remediate.yml` caller, and both `uses:` lines in its `verify-on-deploy.yml` caller, to `@1.2.4`. Nothing else in the callers has to change.

From `1.2.4`, a run that proves its identity to Phone Home is handed the site's HTTP basic credentials along with the site token, when Phone Home holds both the username and the password for the site. The shared workflow masks them and passes them to the runner, which sends them to the site's own origin only, as before. A site whose credentials are kept in Phone Home may therefore delete its `STAGING_BASIC_AUTH_USER` and `STAGING_BASIC_AUTH_PASSWORD` repository secrets once its callers are on `1.2.4`. The callers can keep passing `basic_auth_user` and `basic_auth_password`, because an unset secret passes an empty value and the run then uses the pair from Phone Home. A repository that keeps the secrets still overrides Phone Home: each of `basic_auth_user` and `basic_auth_password` that is set wins over the matching value from the exchange, so a site that keeps them should keep both. A run given its own `phonehome_token` secret makes no exchange, so it still needs the basic-auth secrets.

## Upgrading from 1.2.1

A site moving from `1.2.1` to `1.2.3` (the same code as `1.2.2`, which must not be used because its tag is annotated) moves the `uses:` line in its `remediate.yml` caller, and both `uses:` lines in its `verify-on-deploy.yml` caller, to `@1.2.3`.

The `remediate.yml` caller should also write `deploy_workflow` literally in its `with:` block, as the file name of the site's own deploy workflow (for example `deploy_workflow: deploy-staging.yml`), rather than passing `${{ inputs.deploy_workflow }}` through from the dispatch. Keep the `deploy_workflow` input declared under `workflow_dispatch`, because Phone Home still sends it and GitHub refuses a dispatch that carries an undeclared input, but do not use it. The example caller shows both. The deploy workflow runs only when `verify_origin` is set, so a site that sets `verify_origin: ''` is unaffected by the value.

From `1.2.2`, `remediate.yml` resumes an existing remediation branch only when it is exactly what the workflow would have pushed: one commit on the branch the run was dispatched on, changing only `composer.json`, `composer.lock` and YAML under `config/project` in the working directory, with the commit message the workflow writes for that patch, package and version. Any other branch of that name is deleted and the change is prepared afresh. When a re-run would update an open pull request whose branch fails that check, the run stops with an error so a person can review the pull request. The pull request body names the commit the run prepared and verified, and the run stops before deploying or opening the pull request if the branch has moved off that commit.

From `1.2.2`, the `push` job also validates the content of the files the `prepare` job hands over before it commits them. `composer.json` may change only the dispatched package's constraint, every added or changed package in `composer.lock` must download over https from a host in the new `package_hosts` input, the package must end at the dispatched version, the lock's `content-hash` must match the new `composer.json`, and project config may change only schemaVersion lines. A site whose lock installs a changed package from any other host, such as a private Composer repository, sets `package_hosts` on its caller to the defaults with that host added, or its remediations stop before anything is pushed. The example caller shows the line.

## Upgrading from 1.2.0

A site moving from `1.2.0` to `1.2.1` moves the `uses:` line in its `remediate.yml` caller, and both `uses:` lines in its `verify-on-deploy.yml` caller, to `@1.2.1`. Nothing else changes for a caller written from the examples.

The `runner_ref` input is gone from both shared workflows, because the runner is now always the commit the workflow file was read from. A caller that still passes `runner_ref` must remove it, or GitHub refuses the call. The example callers never passed it.

From `1.2.1`, a run that obtains its token from Phone Home refuses to start unless its `origin`, and its `api_origin` when that is set and differs, is https on exactly the host and port of the site Phone Home named for the run. Hosts are compared exactly, so `www.example.com` and `example.com` are different sites, while a trailing slash or a path makes no difference. A caller whose origin is the site's own URL is unaffected. A run given its own `phonehome_token` secret has no named site, so it skips this check and warns about it. `dashboard_origin` must now be https, except for `localhost` or `127.0.0.1` in local work.

## Upgrading from 1.1.0

A site moving from `1.1.0` to `1.2.0` (or straight to `1.2.1`, following the section above as well) moves the `uses:` line in its `remediate.yml` caller, and both `uses:` lines in its `verify-on-deploy.yml` caller, to `@1.2.0`. Nothing else in the callers changes, and no new secret, input or permission is needed.

From `1.2.0`, a job that obtains its token from Phone Home receives two tokens from the one exchange it makes. The site token goes only to the site's plugin API, and a short-lived run token goes only to Phone Home, for reporting results, storing and reading baselines, uploading screenshots and reading or recording the remediation.

A caller that passes its own `phonehome_token` secret makes no exchange and so receives no run token. Its runs keep working for now, because they send Phone Home the site token as before, but each run warns that this will stop working once Phone Home requires run tokens. Such a site should link its repository and environments in Phone Home, then remove the `phonehome_token` secret from its callers so that every run obtains its tokens from the exchange.

## Upgrading from 1.0.0

A site still on `1.0.0` follows these steps and then moves straight to `1.2.1`, using `@1.2.1` wherever the steps below say `@1.1.0`.


A site moving from `1.0.0` to `1.1.0` changes the following, and nothing else.

1. In the repository's Settings, under Environments, the site creates a `production` environment whose deployment branches are limited to `main` (or the repository's default branch), and a `staging` environment limited to the branches that run against staging, which include the default branch. Neither environment should have required reviewers or a wait timer, because every run would then wait for approval.
2. Each of those environments is linked to the matching site in Phone Home. That is done in Phone Home, not in the repository.
3. In its `remediate.yml` caller, the site moves the `uses:` line to `@1.1.0`, adds `environment:` with the name of the environment behind `verify_origin` (usually `staging`, or the environment of the remediated site when `verify_origin` is empty), and replaces `${{ inputs.verify_origin }}` and `${{ inputs.dashboard_origin }}` in `with:` with the literal origins. It keeps `verify_origin` and `dashboard_origin` declared under `workflow_dispatch.inputs`, now as optional inputs with an empty default, because Phone Home still sends them.
4. In its `verify-on-deploy.yml` caller, the site moves both `uses:` lines to `@1.1.0` and adds `environment:` to both halves, naming the environment linked to the site at `origin`.
5. The callers keep granting the same permissions as before. The shared workflows narrow them per job, so the `remediate.yml` caller still needs `contents: write`, `pull-requests: write`, `actions: write` and `id-token: write`, and the `verify-on-deploy.yml` caller still needs `contents: read` and `id-token: write`.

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
3. Merge to `main`, then tag the merge commit with the bare version, such as `1.0.1`, as a plain (lightweight) tag. GitHub reports an annotated tag's own object id as the workflow's commit, which Phone Home and the runner refuse.
4. Add the new version and its commit to `PHONE_HOME_WORKFLOW_RELEASES` in Phone Home, and deploy Phone Home.
5. For a patch release, move the release line's tag to the same commit, again as a plain tag, such as `git tag -f 1.0 '1.0.1^{commit}'` and `git push -f origin 1.0`. The `^{commit}` makes the line tag point at the commit even if the release tag were ever annotated by mistake. Do this only after step 4, because a run from the line tag is refused while the commit it points at is not on Phone Home's list. A minor or major release starts a new line tag at its own commit instead.

The runner reports the version in `package.json` in its User-Agent, so the two must match.

## History

The workflows and the runner were moved here from `zaengle/craft-phonehome` after its 1.9.0 release, with their history. Plugin releases up to and including 1.9.0 still carry their own copies of the workflows, and those keep working for sites pinned to them until each site moves to this repository.
