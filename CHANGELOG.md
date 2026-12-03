# Changelog

## Unreleased

### Added

- A release line tag, starting with `1.2`, which is moved to each new `1.2.Z` release. A site whose callers pin `@1.2` picks up patch releases without changing its callers. Phone Home accepts a run from a line tag only when the commit it is running is a listed release of that line, so this needs a Phone Home release that understands line tags. The README's "Following a release line" section and its release steps explain how the tag is used and moved.

## 1.2.5

This release makes the remediation commit a signed one, so a repository whose branch rules require signed commits can merge a remediation pull request without squashing it. A site moves to it by changing the tag in its callers; the "Upgrading from 1.2.4" section of the README explains how.

### Changed

- `remediate.yml` now creates the remediation branch and its commit through GitHub's API (the `createCommitOnBranch` mutation, in the new `ci/commit-change.sh`) instead of committing and pushing with git. GitHub signs a commit made this way, so the commit is verified, and a repository whose branch rules require signed commits can merge the remediation pull request with a merge commit instead of having to squash it. The branch name, commit message and pull request title are unchanged. A branch the script created is deleted again if GitHub refuses the commit, so a failed run leaves nothing for the next run to resume.
- The example callers and the README are pinned to `1.2.5`.

## 1.2.4

This release lets a site keep its HTTP basic credentials in Phone Home instead of in its repository. A site moves to it by changing the tag in its callers, and may then delete its `STAGING_BASIC_AUTH_*` secrets; the "Upgrading from 1.2.3" section of the README explains how.

### Added

- `site-verification.yml` reads the `basic_auth` field of the token exchange answer. When Phone Home holds both a username and a password for the site, the workflow masks each of them, and the Authorization header they make, before anything else is done with them, and publishes them to the runner as `PHV_BASIC_AUTH_USER` and `PHV_BASIC_AUTH_PASS`. A value that contains a line break or a NUL character, or is longer than 1024 characters, stops the run with an error that names the field and never the value. An answer with neither, or only one, of the two publishes nothing.

### Changed

- The runner step now takes `PHV_BASIC_AUTH_USER` and `PHV_BASIC_AUTH_PASS` from the `basic_auth_user` and `basic_auth_password` secrets when they are set, and otherwise from the exchange, as it already does for the Cloudflare Access pair. A repository that keeps its secrets sees no change.
- `remediate.yml` passes the same secrets to both halves of its verification as before, so a remediation picks up the credentials from Phone Home through the nested `site-verification.yml` with no change of its own.
- The example callers and the README are pinned to `1.2.4`.

## 1.2.3

This release is the same code as 1.2.2, tagged as a plain tag. The 1.2.2 tag is an annotated tag, and GitHub reports an annotated tag's own object id as `job.workflow_sha` while the runner checkout resolves to the commit, so every run that calls 1.2.2 stops at the check that the runner is the workflow's own commit. A site moves from 1.2.1 by following the "Upgrading from 1.2.1" section with `1.2.3` in place of `1.2.2`, and a site on 1.2.2 changes only the tag in its callers.

## 1.2.2

This release hardens how `remediate.yml` treats a remediation branch that already exists, validates the content of the files the `prepare` job hands over before the `push` job commits them, and ties the pull request to the commit the run prepared. It also pins the Playwright image by digest, accepts only safe page ids, and reduces the remaining text from the `prepare` job to safe characters in the pull request body. A site moves to it by changing the tag in its callers and writing `deploy_workflow` literally in its `remediate.yml` caller, and by setting `package_hosts` if it installs packages from a host other than GitHub or Packagist; the "Upgrading from 1.2.1" section of the README explains both.

### Added

- `remediate.yml` accepts a `package_hosts` input, which lists the hosts an added or changed package in `composer.lock` may be downloaded from. It defaults to `api.github.com github.com codeload.github.com repo.packagist.org packagist.org`.

### Changed

- The `push` job now validates the content of the files the `prepare` job hands over, against the base branch, before it commits anything. The check is `ci/check-change.php`, which reads the files as data and runs none of the site's code. A failed rule stops the run with an error naming the rule and the file or package, and nothing is committed or pushed.
  - `composer.json` may differ from the base branch only in the constraint for the dispatched package, under `require` or `require-dev` where the base lists it.
  - Every package in `composer.lock` that is added or changed must have its dist and source URLs on https and on a host in `package_hosts`. The dispatched package must end at the dispatched version, and the lock's `content-hash` must be the one Composer computes for the new `composer.json`.
  - A project config file must already exist on the base branch, and only its `system.schemaVersion` and `plugins.<handle>.schemaVersion` lines may change.
- The "What moved" list in the pull request body is now recomputed by the `push` job from the base and new `composer.lock`, rather than taken from the `prepare` job. It covers dev packages and lists removed packages, and any character outside a package name or version is replaced with `?`. The `prepare` job no longer publishes `moved` or `count`.

- The `check` job resumes an existing remediation branch only when it is exactly what the `push` job would have made. The branch must be one commit ahead of the branch the run was dispatched on, with a single parent on that branch. The commit must change only `composer.json`, `composer.lock` and YAML under `config/project` in the working directory, as regular files, and its message must be the one the `push` job writes for the dispatch's package, version and patch. The check is `ci/check-branch.sh`, which reads only git history and runs none of the site's code.
- A branch that fails the check is deleted with a warning naming what failed, and the change is prepared afresh. When a re-run would update an open pull request whose branch fails the check, the run stops with an error instead, so a person can review or close the pull request. A branch whose pull request was merged or closed is still deleted and prepared afresh, and a new dispatch still leaves an open pull request alone.
- The `push` job, or the `check` job when it adopts a branch, publishes the commit the run prepared. The comparison waits for the environment to report that commit rather than the branch, and the pull request body names it.
- The site's deploy workflow is still started on the branch, because `workflow_dispatch` and the deploy hooks sites use deploy a branch rather than a commit. The `deploy` job therefore checks that the branch still points at the prepared commit before it starts the deploy, and the `pull_request` job checks again before it opens or updates the pull request. Each stops the run with an error if the branch has moved (`ci/check-head.sh`).
- The example callers are pinned to `1.2.2`.
- The Playwright image in `site-verification.yml` and in the DDEV service is pinned by digest as well as by tag, so both run the same image.
- The runner accepts only page ids of 1 to 64 letters, digits, hyphens and underscores, starting with a letter or digit, and refuses a manifest in which two pages share an id. A site whose manifest breaks either rule gets an `invalid_manifest` result naming the page. The same rule is applied to a frozen manifest before a comparison, to the manifest and snapshot file names of a baseline restored from Phone Home, which must be a page id followed by `.png` or `.txt`, and to the screenshots the runner sends to Phone Home.
- `ci/pr-body.sh` reduces `SCOPE_REASON`, `SCHEMA_CHANGES`, `APPLY_LOCALLY`, `SCHEMA_UNKNOWN`, `SCHEMA_ERROR` and `DEPLOY_CONFIRMATION` to letters, digits, spaces and ordinary punctuation before writing them into the pull request body, and replaces any other character with `?`. Single-line values are kept on one line and cut to 400 characters, and each line of a list is cut to 200. A `SCOPE` other than `exact`, `dependencies`, `all` or empty stops the script with an error.
- The example `remediate.yml` caller writes `deploy_workflow` literally in its `with:` block instead of passing the dispatch input through. The input stays declared, because Phone Home still sends it. The shared workflow's own `deploy_workflow` input is unchanged.

## 1.2.1

This release hardens the shared workflows so that a pinned release tag fixes both the code that runs and where a site token can be sent. A site moves to it by changing only the tag in its callers, unless a caller passes `runner_ref`; the "Upgrading from 1.2.0" section of the README explains that case.

### Removed

- The `runner_ref` input is removed from `remediate.yml` and `site-verification.yml`. The runner is always checked out at `job.workflow_sha`, the commit the workflow file was read from, and the `check` job no longer publishes a `runner_ref` output.

### Changed

- Every job that checks out the runner now checks, before using it, that the checkout is `job.workflow_sha`, and stops with an error when it is not.
- `ci/site-token.sh` now refuses an exchange answer that does not name the site under `site.url`, and refuses a dashboard origin that is not https, except for `localhost` or `127.0.0.1` in local work.
- The verification job publishes the site Phone Home named as `PHV_SITE_URL`. When it is set, the runner refuses to start unless `PHV_ORIGIN`, and `PHV_API_ORIGIN` when it differs, is https on exactly that site's host and port. A run given its own `phonehome_token` has no named site, so it skips this check, and `site-token.sh` says so in its existing warning.
- The runner refuses a `PHV_DASHBOARD_ORIGIN` that is not https, with the same exception for local work.
- The token steps refuse, or in the pull request job drop with a warning, any value from the exchange that does not look like a token before it reaches `GITHUB_ENV`. The heredoc delimiters written to `GITHUB_ENV` and `GITHUB_OUTPUT` are now random rather than fixed.
- Checkouts in jobs that push nothing keep no credentials, and `setup-php` is given no token in the job that runs Composer.
- The runner's dependencies are installed with `npm ci --ignore-scripts`.
- The example callers are pinned to `1.2.1`.

## 1.2.0

This release hardens how the runner authenticates to Phone Home by keeping the site token and the token used for Phone Home apart. A site moves to it by changing only the tag in its callers; the "Upgrading from 1.1.0" section of the README explains the one case that needs more.

### Changed

- `ci/site-token.sh --json` now passes through the `run_token` and `run_token_expires_at` fields that Phone Home returns from the token exchange, alongside the site token. The default output, the site token alone, is unchanged.
- `ci/site-token.sh` accepts a new `--run-token` option that prints the run token alone, and fails with a clear message when Phone Home's answer carries none. When the caller supplied its own `PHV_TOKEN`, it prints that token instead and writes a warning that the run's requests to Phone Home will stop working once Phone Home requires run tokens. The same warning is written for `--json` in that case, and an unknown option is now refused.
- The verification job in `site-verification.yml` takes both tokens from its single exchange, masks both, and publishes the run token as `PHV_RUN_TOKEN` beside `PHV_TOKEN`.
- The pull request job in `remediate.yml` now makes its single exchange with `--json`, masks both tokens, and sends Phone Home the run token when reading the assessment behind a patch and when recording the pull request. It sends the site token only when there is no run token, and it no longer keeps the site token in its environment, because it never talks to the site.
- The runner sends the run token, when `PHV_RUN_TOKEN` is set, on every request to Phone Home: the baseline check, the baseline upload and its seal, the baseline download, the result report and the screenshot uploads. It still sends the site token on every request to the site's plugin API, and never sends the run token there. The choice is made in one place, `dashboardToken()` in `src/config.ts`, and without a run token Phone Home is sent the site token as before.
- The example callers are pinned to `1.2.0`.

### Deprecated

- Passing a `phonehome_token` secret to the shared workflows still works, but such a run makes no exchange and receives no run token, so it authenticates to Phone Home with the site token and warns that this will stop working once Phone Home requires run tokens. Sites should link their repository in Phone Home and remove the secret.

## 1.1.0

This release hardens how the shared workflows obtain a site token and how they write to a site's repository. A site must change its callers and create GitHub environments before it moves to this tag; the "Upgrading from 1.0.0" section of the README lists exactly what to change.

### Changed

- Both reusable workflows take a new required `environment` input, which names the GitHub environment in the calling repository that may act for the site being verified or remediated. Every job that obtains a site token from Phone Home now runs in that environment, so GitHub applies the environment's deployment branch rules before the job starts, and the identity token the job presents names the environment.
- `ci/site-token.sh` now requests the GitHub identity token for an audience equal to the dashboard origin, with any trailing slash removed, instead of the fixed audience `phone-home`. The audience is URL-encoded in the request, and `PHV_OIDC_AUDIENCE` still overrides it. The exchange body still carries the site's `origin`.
- `remediate.yml` now refuses a dispatch whose `branch` is not `security/patch-<patch_id>-site-<site_id>` for the dispatch's own `patch_id`, and for its own `site_id` when one is given. The first job fails with an error saying why, before anything is changed.
- Neither reusable workflow grants any permission at the top level any more, and each job declares only the permissions it needs.
- The Composer update in `remediate.yml` now runs in a job that can only read the repository and keeps no token in its checkouts. It hands the changed `composer.json`, `composer.lock` and project config files to a new `push` job as an artifact, and that job, which runs no Composer, is the only one that commits and pushes. The `push` job accepts only `composer.json`, `composer.lock` and YAML files under `config/project` from the artifact.
- The checkouts in `site-verification.yml` no longer keep a token on disk.
- The example callers now write `verify_origin`, `dashboard_origin` and `environment` into their `with:` blocks as values the site fills in, rather than passing through what a dispatch sends. The example `remediate.yml` still declares `verify_origin` and `dashboard_origin` as optional dispatch inputs, because Phone Home still sends them and GitHub refuses a dispatch with an undeclared input, but it does not use them.
- The example callers are pinned to `1.1.0` and explain how to create the `production` and `staging` environments.

## 1.0.0

The first release from this repository. The workflows and the runner are the same as in `zaengle/craft-phonehome` 1.9.0, except that they now check out the runner from this repository, and the runner reports this repository's version in its User-Agent.
