# Site verification runner

A proof of concept for the inspection half of security-patch automation. The plugin describes what
to check, this runner executes those checks before and after a change, and an operator reads the
result. Nothing here opens a pull request, promotes a release, or decides anything.

It lives in its own repository, apart from the plugin, so that it and the workflows that run it are
released on their own schedule.

## How a run works

A run has two halves that share one frozen bundle under `runs/<run-id>/`.

`capture` reads the manifest from the site's plugin API, freezes it alongside a baseline screenshot
of every page it names, and stops. `compare` reloads that exact bundle, confirms the site is still
answering, re-runs the frozen definitions, and writes `result.json`.

The frozen bundle is what makes the pair meaningful. A compare run never adopts the site's current
definitions, so a page deleted between the two halves fails rather than quietly leaving the suite.

## Running it

The runner belongs inside the pilot site's DDEV project, in a container pinned to the same
Playwright version as the package. That keeps the browser, the operating system that renders the
screenshots, and the packages that drive them identical between one run and the next — and
identical to CI, once CI runs the same image. A baseline captured on a Mac will not compare cleanly
against one captured in a container, so the environment is part of the contract.

Copy the files in `ddev/` into the pilot site (see `ddev/README.md`), then:

```bash
ddev verify setup                  # install dependencies in the container, once
ddev verify capture trial-001
# change something, or deploy
ddev verify compare trial-001
```

The `verify` command reads the site's own `PHONEHOME_TOKEN`, so both halves of a pair cannot be run
against different credentials by accident.

### Addressing the site

The container reaches the site at `http://ddev-<project>-web`, its full container name, over plain
HTTP inside the project network. It deliberately does **not** use DDEV's `web` service alias: every
running DDEV project publishes that alias on the shared `ddev_default` network, so it resolves to
whichever projects happen to be up and can point the runner at a different site entirely.

### Running on the host instead

Possible, but only for a quick look. Screenshots captured on macOS will not match ones captured in
a container.

```bash
npm install
npm run install-browser

export PHV_ORIGIN=https://example.ddev.site
export PHV_TOKEN=<the site's PHONEHOME_TOKEN>
export PHV_RUN_ID=trial-001
export PHV_INSECURE_TLS=1   # local DDEV certificates only

npm run capture
npm run compare
```

`PHV_RUN_ID` is optional for `capture` and required for `compare`, because a compare run has to be
told which baseline it is comparing against. Generating one would compare a run against itself.

| Variable | Purpose |
|---|---|
| `PHV_ORIGIN` | Origin the manifest's relative paths resolve against |
| `PHV_TOKEN` | The site's plugin API token. In CI a job can obtain it from Phone Home instead; see below |
| `PHV_SITE_URL` | The site Phone Home named when it handed the run its token. When set, the run refuses to start unless `PHV_ORIGIN`, and a different `PHV_API_ORIGIN`, is https on exactly its host and port. The shared workflow sets it from the exchange |
| `PHV_RUN_TOKEN` | A short-lived token Phone Home issued for this run, sent to Phone Home in place of `PHV_TOKEN` and never to the site. Optional; without it Phone Home is sent `PHV_TOKEN` |
| `PHV_RUN_ID` | Identifies the frozen bundle |
| `PHV_API_ORIGIN` | Plugin API origin, when it differs from the site origin |
| `PHV_INSECURE_TLS` | Accepts a self-signed certificate, for one request, for local work only |
| `PHV_EXPECT_LOCK` | For `compare`: a `composer.lock` the environment must report before the after side is captured |
| `PHV_EXPECT_COMMIT` | For `compare`: the commit `PHV_EXPECT_LOCK` came from, which decides the wait when the environment reports its commit |
| `PHV_DEPLOY_TIMEOUT` | Seconds to wait for the environment to report `PHV_EXPECT_LOCK`, 900 by default |

## Running it in CI

A baseline lives in Phone Home rather than on disk, so the two halves of a pair need not share a
machine — which in CI they cannot, since each job gets a fresh one. Set `PHV_DASHBOARD_ORIGIN` and
a capture pushes its bundle; a comparison with nothing local pulls it back before anything reads it.

`.github/workflows/site-verification.yml` in this repository is a reusable workflow. A site calls it
around its existing deploy; see `examples/verify-on-deploy.yml` for the whole file to copy.

A comparison waits for the environment rather than for whatever started it. The workflow checks out
the `composer.lock` of the commit the comparison is about (`lock_ref`, which defaults to the commit
that started the calling workflow) and the runner polls the plugin's report until the environment
reports that commit, or that lock file's hash when it cannot find its commit, or, from a plugin
older than 1.8.3, the Craft and plugin versions the lock file records. Which of the three confirmed
it is recorded in the result as `deploy_confirmation` and published as `deploy_confirmed_by`. When `deploy_timeout` passes first, the outcome
is `inconclusive` with a reason naming the versions it was waiting for, never `passed`. A host that
deploys on its own after a push is the case this exists for: without it the comparison measured the
environment before the deploy reached it.

The workflow publishes two outputs, `overall` and `summary`, carrying what the runner concluded. A
caller that quotes the result anywhere should read those rather than the job's status: the job
fails on purpose when a comparison finds something, and a caller that tolerates that failure sees
it as a success. `.github/workflows/remediate.yml` is the worked example, running a capture and a
compare under one run id around a deploy and writing the outcome into a draft pull request.

No Phone Home secret has to live in the site's repository. A job granted `id-token: write` holds
an OIDC token GitHub signed for it, naming the repository, the run and the GitHub environment the
job runs in; `ci/site-token.sh` presents that to Phone Home, which checks the signature against
GitHub's published keys and hands back the token of the site linked to that environment. Every
grant is recorded there. A repository Phone Home has not linked passes a `phonehome_token` secret
instead, and that always wins when set.

The exchange answers with two tokens. `token` is the long-lived site token, which the runner sends
only to the site's plugin API. `run_token` is a short-lived token, with its expiry in
`run_token_expires_at`, which the runner sends only to Phone Home: when it checks for, stores or
reads a baseline, reports the result, and uploads screenshots, and when `remediate.yml` reads the
assessment behind a patch and records the pull request. Phone Home accepts each identity token only
once, so every job makes a single exchange with `ci/site-token.sh --json` and takes both tokens
from its answer, masks both, and publishes the run token as `PHV_RUN_TOKEN` beside `PHV_TOKEN`. The
runner chooses the token for each request to Phone Home in one place, `dashboardToken()` in
`src/config.ts`, which returns the run token when there is one and the site token otherwise.
`ci/site-token.sh --run-token` prints the run token alone, for a step that needs nothing else.

The exchange also names the site the token belongs to, under `site.url`, and an answer that names
none is refused. The shared workflow passes it to the runner as `PHV_SITE_URL`, and the runner's
configuration, before anything is sent anywhere, refuses to run unless the origin it renders is
https on exactly that site's host and port. A separate `api_origin` is held to the same host. Hosts
are compared exactly, so `www.example.com` and `example.com` are different sites, and a trailing
slash or a path makes no difference. The dashboard origin must be https, except for `localhost`
or `127.0.0.1` in local work.

The runner is always checked out at `job.workflow_sha`, the commit the workflow file was read from,
and each job checks that before it uses the runner. A caller cannot choose another commit, so
pinning a release tag pins the code that runs. Every value the token step writes to `GITHUB_ENV`
must look like a token, and each block is written under a random delimiter.

A run given a `phonehome_token` secret makes no exchange and has no run token, so it sends Phone
Home the site token, as every run did before 1.2.0. `ci/site-token.sh` warns when this happens,
because those requests will stop working once Phone Home requires run tokens. The cure is to link
the repository in Phone Home and remove the secret from the callers.

The identity token is requested for an audience equal to the dashboard origin, with any trailing
slash removed, so a token minted for one Phone Home instance is not accepted by another.
`PHV_OIDC_AUDIENCE` overrides it. The exchange body also names the site's `origin`, which Phone
Home still reads while sites move to environment-scoped tokens.

Both shared workflows take a required `environment` input, the name of the GitHub environment in
the calling repository that may act for the site, such as `production` or `staging`. Every job
that runs `ci/site-token.sh` declares it, so GitHub applies that environment's deployment branch
rules before the job starts. In `remediate.yml` the capture, the comparison and the pull request
job all run in the one environment the caller names, which is the environment behind
`verify_origin`, and so all three obtain the same site's token. A site with nowhere to verify names
the environment of the site being remediated instead. Create the environments, with their branch
rules, before the first run; the example callers explain how.

Each job in the shared workflows holds only the permissions it needs, and nothing is granted at
the top level. In `remediate.yml` the `prepare` job, which runs Composer and so runs whatever code
the site's Composer plugins carry, can only read the repository and keeps no token in its
checkouts. It hands `composer.json`, `composer.lock` and any project config files it changed to the
`push` job as an artifact. `push` runs no Composer, accepts only those files from the artifact,
validates their content against the base branch with `ci/check-change.php`, and is the only job
that commits and pushes. `composer.json` may change only the dispatched package's constraint. Every
package `composer.lock` adds or changes must download over https from a host in `package_hosts`,
the package must end at the dispatched version, and the lock's `content-hash` must be the one
Composer computes for the new `composer.json`. A project config file must already exist, and only
its `system.schemaVersion` and `plugins.<handle>.schemaVersion` lines may change. A failed rule
stops the run before anything is committed. The "What moved" list in the pull request is recomputed
by `push` from the two lock files rather than taken from `prepare`. A remediation branch must be named
`security/patch-<patch_id>-site-<site_id>` for the dispatch's own patch and site, or the first job
stops the run before anything is changed.

A site that opts in to remediation copies `examples/remediate.yml`, the thin workflow Phone Home
dispatches. It writes its own `verify_origin`, `dashboard_origin` and `environment` into the call,
and still declares `verify_origin` and `dashboard_origin` as dispatch inputs without using them,
because Phone Home still sends them and GitHub refuses a dispatch with an undeclared input. A site that can deploy also copies `examples/deploy-staging.yml`, the deploy contract:
the site's own deploy behind a `workflow_dispatch` trigger, which deploys the ref it was started on
and fails when it knows the deploy failed. The remediation workflow starts it, waits on it, and
does not compare when it failed. Its finishing is not the proof that the environment is running
the ref; the environment's own report is. The plugin reports the commit it is running, or its
lock file's hash, and the comparison waits for that, up to `deploy_timeout`, before capturing
anything. A deploy hook that answers as soon as a deploy is queued therefore makes the comparison
slower, not wrong, though waiting for the deploy to finish where the host can report it keeps the
comparison prompt. A site that
names no deploy workflow is dispatched with no environment at all; the branch is pushed and the
pull request opened, marked as not verified, and that is the whole of what it gets.

A site that keeps its Craft application in a subdirectory rather than at the repository root sets
`working_directory` on its `remediate.yml` caller, for example to `src`. Every Composer step, the
lock file read and the commit of the lock file then run there, and the comparison waits for the
lock file found there. The same site sets `lock_path` to `src/composer.lock` on the `verify` job
of its `verify-on-deploy.yml`, which is the only file a comparison reads from the repository.

Three things decide whether a pair is comparable, and all three are enforced rather than assumed:

- **The browser and platform.** A baseline records its Playwright version, Chromium version,
  Chromium revision and platform, and a comparison against a different one is refused. The workflow
  pins the same image the local DDEV service uses for exactly this reason.
- **The origin.** A baseline captured against one origin is not comparable against another, so a
  local bundle can never be used against staging even by accident.
- **The run id.** Both halves must share one, and it must be new. Re-capturing over a sealed
  baseline is refused, because otherwise a comparison that found a regression could be made to pass
  by running capture again. A site's own pair should use `<commit SHA>-<GitHub run id>-<attempt>`.
  It must begin with the full SHA of the deployed commit, because Phone Home links a comparison to
  a security remediation by reading that SHA from the start of the run id; an id that does not begin
  with it is recorded but never linked to a patch.

Note that **CI captures its own baselines**. A baseline taken on an Apple Silicon Mac records
`linux-arm64` and will never match a GitHub runner's `linux-x64`; the origins differ too. Local
bundles are for local work.

If the environment sits behind HTTP basic auth — staging commonly does — set `PHV_BASIC_AUTH_USER`
and `PHV_BASIC_AUTH_PASS`. These credentials cover the browser and the plugin API when it is on the
same origin. A separate `PHV_API_ORIGIN` receives only the Phone Home token. Without credentials a
protected API makes the run inconclusive, and protected pages cannot be verified.

In the shared workflows they are the `basic_auth_user` and `basic_auth_password` secrets. From 1.2.4
a site that is linked in Phone Home can keep the credentials there instead, and Phone Home answers
`ci/site-token.sh --json` with them under `basic_auth` when it holds both the username and the
password. The shared workflow masks each value, refuses one that contains a line break or a NUL
character or is longer than 1024 characters, and sets the two variables from them. When the
repository passes the `basic_auth_user` and `basic_auth_password` secrets, they win over the
exchange. Either way the runner sends the credentials to the site's own origin only.

If Cloudflare Access sits in front of the environment, create a service token in Cloudflare Zero
Trust, allow it on the environment's Access application with a Service Auth policy, and set
`PHV_CF_ACCESS_CLIENT_ID` and `PHV_CF_ACCESS_CLIENT_SECRET`. In the shared workflows they are the
`cf_access_client_id` and `cf_access_client_secret` secrets. The two must be set together, and a run
with only one of them is reported inconclusive, naming the one that is missing. The token is sent to
the site's own origin only, like basic auth: never to a separate `PHV_API_ORIGIN`, the Phone Home
dashboard, or any other host a page loads from. In the browser each request to the site is sent one hop at a time, so a
redirect to another host, such as an image transform handed off to a CDN, does not carry the token
with it. A redirect within the site is followed on the cookie Access sets. In Access's strict
service-token mode no cookie is set, so a page that redirects within the site is reported
unreachable. With a token set, the site's service workers are blocked, because their requests
would reach Access without it. Basic auth and a service token can be used together.

A site that is linked in Phone Home can keep the service token there instead, on the site's edit
page, next to its basic auth credentials. Phone Home then answers `ci/site-token.sh --json` with
the pair under `cloudflare_access` alongside the site token, and the shared workflow masks both
values and sets the two variables from them. The repository holds no copy. When the repository
does pass the `cf_access_client_id` and `cf_access_client_secret` secrets, they win, as its own
`phonehome_token` wins over the exchange.

## What a remediation leaves behind

Sites may rely on three strings the shared `remediate.yml` produces, to recognise a remediation
merge after it lands and to read the patch, package and version from it:

- **The branch**, named by Phone Home: `security/patch-<patch>-site-<site>`.
- **The pull request title**: `Security: <package> to <version>`.
- **The commit message**: `Security: <package> to <version> (Phone Home patch <patch>)`. It
  survives merge, rebase and squash merges whose body carries the commit messages.

A site's `verify-on-deploy.yml` can, for example, read the pushed commit's pull request branch to
decide that a push is a remediation, and pass the package and version to the comparison as
`expect_package` and `expect_version`. Changing any of these three strings would quietly turn that
off for every such site, so a change to them is a breaking change and is called out in the
changelog. Their formats are pinned by tests.

## Resuming a remediation branch

A run that finds its remediation branch already there resumes it only when the branch is exactly
what the `push` job would have pushed: one commit ahead of the branch the run was dispatched on,
with a single parent on that branch, changing only `composer.json`, `composer.lock` and YAML under
`config/project` in the working directory, with the commit message above for this dispatch's
package, version and patch. `ci/check-branch.sh` decides this in the `check` job, which runs none of
the site's code. A branch that fails is deleted and the change prepared afresh. When a re-run would
update an open pull request whose branch fails, the run stops for a person to review it instead.

The commit the run prepared or adopted is named in the pull request body, and it is what the
comparison waits for the environment to report. The site's deploy is started on the branch, because
`workflow_dispatch` and branch-based deploy hooks cannot deploy a commit, so `ci/check-head.sh`
checks that the branch still points at that commit before the deploy starts and again before the
pull request is opened or updated, and stops the run if it has moved.

## Project config and schema versions

A remediation keeps project config in step with the schema versions it installs: it rewrites
each moved plugin's `schemaVersion`, and Craft's, in `config/project/` and commits it with the
lock. It cannot reproduce a migration that writes project config, so when an update brings a new
one, the pull request leads with a warning to apply it locally, the branch is not deployed or
compared, and the workflow tries to add the `phone-home: apply locally` label. Create that label
in the site's repository once; the job's token can add an existing label but not create one. The
check for such migrations reads their source, so it is a heuristic: it catches `set` and `remove`
on the project config service and the Craft methods that save project config, and it ignores
migrations that only read it.

## Outcomes

Results are four states rather than pass and fail, because the difference between them is the thing
the report exists to communicate.

- `passed` — the page matched its baseline and its required element was visible.
- `changes_detected` — the page looks different. This needs a person to interpret it and does not by
  itself mean the site is broken.
- `failed` — a required element was missing, or the page returned an error status.
- `inconclusive` — the run could not establish anything. A missing baseline, an unreachable site, a
  manifest the site has not enabled, and a manifest with a typo all land here. So does a comparison
  that was told to expect a change (`PHV_EXPECT_CHANGE=1`, which `ddev verify run` and the
  remediation workflow set) when the site reports the same Craft and plugin versions as at baseline:
  the change never reached the environment, and a clean result about the old code is not evidence.

Every comparison records what the site says moved since the baseline as `environment_delta`, by
version, for Craft and each plugin. That, not the lock file, is what says the change arrived. A
baseline captured before versions were recorded reads as unknown, never as unchanged.

A required failure or an inconclusive result takes precedence in the overall summary, but every
individual outcome stays visible in `result.json`.

## Properties worth preserving

These are the behaviours the proof of concept was built to demonstrate, and the ones most likely to
be lost in a later refactor.

- **A missing baseline never becomes a new reference.** Playwright is configured with
  `updateSnapshots: 'none'` for comparison, so an absent snapshot fails the check instead of being
  written and reported as a pass.
- **A run gets one attempt.** Retries are off, because a visual check retried until it passes is not
  evidence.
- **The site is confirmed to be answering before any page result is believed.** A host that has gone
  away can still serve a router's 404 for every path, which reads as a page-by-page failure when it
  is really an inability to verify anything.
- **Manifest drift is recorded, never acted on.** The frozen definitions run either way.
- **The manifest carries no credentials and no absolute URLs.** The origin and the token are given
  to the runner separately, and the plugin rejects any path that would leave the site.

## Known limits

Screenshot baselines are specific to the environment that captured them. Running both halves in the
pinned container is what makes them portable; capturing on the host and comparing in the container,
or the reverse, will not work. Recalibrate whenever the image version changes.

A matching pair of screenshots cannot detect a defect that was already present when the baseline was
captured, and it cannot prove a form submits.
