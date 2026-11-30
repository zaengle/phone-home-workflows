# Changelog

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
