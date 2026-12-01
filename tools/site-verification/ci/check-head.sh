#!/usr/bin/env bash
#
# Fails unless the remediation branch still points at the commit this run prepared or adopted.
#
# The site's deploy workflow is started on a branch, because workflow_dispatch accepts a branch or a
# tag and not a commit, and the deploy hooks sites use (Forge, Servd and the like) deploy a branch
# too. So a commit pushed to the branch after this run prepared it could be what gets deployed, and
# would sit in a pull request that says Phone Home prepared it. The `deploy` job runs this before it
# starts the deploy, and the `pull_request` job runs it before it opens or updates the pull request.
#
#   BRANCH              The remediation branch.
#   EXPECTED_SHA        The commit this run prepared or adopted.
#   GITHUB_REPOSITORY   owner/name, which a job sets.
#   GH_TOKEN            A token that can read the repository's refs.

set -euo pipefail

: "${BRANCH:?BRANCH is required}" "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}" "${EXPECTED_SHA:=}"

if [[ ! "$EXPECTED_SHA" =~ ^[0-9a-f]{40}$ ]]; then
    echo "::error::This run does not know which commit of ${BRANCH} it prepared, so it will not deploy the branch or put it in a pull request."
    exit 1
fi

actual="$(gh api "repos/${GITHUB_REPOSITORY}/git/ref/heads/${BRANCH}" --jq .object.sha 2>/dev/null || true)"

if [ "$actual" != "$EXPECTED_SHA" ]; then
    echo "::error::${BRANCH} now points at ${actual:-nothing}, not at ${EXPECTED_SHA}, the commit this run prepared. It was changed outside Phone Home after this run prepared it, so the run stops here. A person needs to review the branch and any pull request for it."
    exit 1
fi

echo "${BRANCH} is still at ${EXPECTED_SHA}."
