#!/usr/bin/env bash
#
# Creates the remediation branch and its one commit through GitHub's API rather than with git push.
#
# GitHub signs a commit made through the GraphQL createCommitOnBranch mutation with its own key, so
# the commit is verified. A commit pushed with git from a runner is not, and a repository whose
# branch rules require signed commits then refuses to merge the pull request except by squashing.
#
# The branch is created at BASE_SHA first, because createCommitOnBranch only adds to a branch that
# exists, and the mutation names BASE_SHA as the head it expects, so the commit lands on exactly the
# commit the change was checked against. A branch created here is deleted again if the commit fails,
# so a failed run leaves nothing behind for a re-run to resume.
#
# Environment:
#   BRANCH              The branch to create, which must not exist yet.
#   BASE_SHA            The commit to create it at, which the change was prepared and checked on.
#   MESSAGE             The commit message.
#   FILES               The files to commit, one path per line, relative to the repository root.
#                       Each is read from the working tree; a path missing there is committed as
#                       a deletion.
#   GH_TOKEN            A token with contents: write on the repository.
#   GITHUB_REPOSITORY   owner/name.
#   GITHUB_API_URL      Set by GitHub Actions; https://api.github.com when unset.
#   GITHUB_GRAPHQL_URL  Set by GitHub Actions; https://api.github.com/graphql when unset.
#   GITHUB_OUTPUT       Receives head_sha, the commit created.
#
# Run from the repository root.
set -euo pipefail

api="${GITHUB_API_URL:-https://api.github.com}"
graphql="${GITHUB_GRAPHQL_URL:-https://api.github.com/graphql}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

request() {
    # method, url, body file (or empty); prints the response body and fails on any non-2xx answer.
    local method="$1" url="$2" body="${3:-}" status
    local args=(-sS -o "$work/response" -w '%{http_code}' -X "$method"
        -H "Authorization: Bearer ${GH_TOKEN}"
        -H 'Accept: application/vnd.github+json'
        -H 'X-GitHub-Api-Version: 2022-11-28')
    if [ -n "$body" ]; then
        args+=(-H 'Content-Type: application/json' --data-binary "@$body")
    fi
    status="$(curl "${args[@]}" "$url")" || return 1
    if [[ ! "$status" =~ ^2 ]]; then
        echo "::error::GitHub answered $method $url with HTTP $status: $(head -c 500 "$work/response")" >&2
        return 1
    fi
    cat "$work/response"
}

for name in BRANCH BASE_SHA MESSAGE FILES GH_TOKEN GITHUB_REPOSITORY GITHUB_OUTPUT; do
    if [ -z "${!name:-}" ]; then
        echo "::error::$name is not set, so the remediation commit cannot be made." >&2
        exit 1
    fi
done

if [[ ! "$BASE_SHA" =~ ^[0-9a-f]{40}$ ]]; then
    echo "::error::BASE_SHA is not a full commit SHA, so the branch cannot be created at it." >&2
    exit 1
fi

# The file changes, built one file at a time so no file's contents pass through an argument list.
echo '{"additions":[],"deletions":[]}' > "$work/changes.json"
while IFS= read -r path; do
    [ -n "$path" ] || continue
    if [[ "$path" == /* ]] || [[ "/$path/" == */../* ]]; then
        echo "::error::'$path' is not a path inside the repository, so it is not committed." >&2
        exit 1
    fi
    if [ -f "$path" ]; then
        base64 < "$path" | tr -d '\n' > "$work/contents"
        jq --arg path "$path" --rawfile contents "$work/contents" \
            '.additions += [{path: $path, contents: $contents}]' "$work/changes.json" > "$work/next.json"
    else
        jq --arg path "$path" '.deletions += [{path: $path}]' "$work/changes.json" > "$work/next.json"
    fi
    mv "$work/next.json" "$work/changes.json"
done <<< "$FILES"

if [ "$(jq '(.additions | length) + (.deletions | length)' "$work/changes.json")" -eq 0 ]; then
    echo "::error::FILES names no file, so there is nothing to commit." >&2
    exit 1
fi

jq -n --arg ref "refs/heads/$BRANCH" --arg sha "$BASE_SHA" '{ref: $ref, sha: $sha}' > "$work/ref.json"
request POST "$api/repos/$GITHUB_REPOSITORY/git/refs" "$work/ref.json" > /dev/null

created=1
cleanup() {
    if [ "${created:-0}" = 1 ]; then
        echo "Deleting $BRANCH, because its commit was not made." >&2
        request DELETE "$api/repos/$GITHUB_REPOSITORY/git/refs/heads/$BRANCH" > /dev/null || \
            echo "::warning::$BRANCH could not be deleted; the next run's check job deletes a branch it cannot resume." >&2
    fi
    rm -rf "$work"
}
trap cleanup EXIT

# The headline is the first line of the message and the body the rest, which is how git would
# split it, so the message reads the same as a commit made with git commit -m.
headline="${MESSAGE%%$'\n'*}"
body=""
if [[ "$MESSAGE" == *$'\n'* ]]; then
    body="${MESSAGE#*$'\n'}"
fi

jq -n \
    --arg repo "$GITHUB_REPOSITORY" \
    --arg branch "$BRANCH" \
    --arg expected "$BASE_SHA" \
    --arg headline "$headline" \
    --arg body "$body" \
    --slurpfile changes "$work/changes.json" \
    '{
        query: "mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } } }",
        variables: { input: {
            branch: { repositoryNameWithOwner: $repo, branchName: $branch },
            expectedHeadOid: $expected,
            message: ({ headline: $headline } + (if $body == "" then {} else { body: $body } end)),
            fileChanges: $changes[0]
        } }
    }' > "$work/mutation.json"

request POST "$graphql" "$work/mutation.json" > "$work/result.json"

if [ "$(jq '(.errors // []) | length' "$work/result.json")" -ne 0 ]; then
    echo "::error::GitHub refused the commit: $(jq -c '.errors' "$work/result.json" | head -c 500)" >&2
    exit 1
fi

oid="$(jq -r '.data.createCommitOnBranch.commit.oid // empty' "$work/result.json")"
if [[ ! "$oid" =~ ^[0-9a-f]{40}$ ]]; then
    echo "::error::GitHub did not answer with the commit it made, so the run cannot say what it pushed." >&2
    exit 1
fi

created=0
echo "head_sha=$oid" >> "$GITHUB_OUTPUT"
echo "Committed $oid on $BRANCH, signed by GitHub."
