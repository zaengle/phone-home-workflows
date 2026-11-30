#!/usr/bin/env bash
#
# Decides whether an existing remediation branch is exactly what the `push` job of
# .github/workflows/remediate.yml would have made, so that a run may adopt it rather than prepare
# the change again.
#
# Called by the `check` job, which runs none of the site's code, with both refs already fetched.
# Reads only commits and trees, so a blobless fetch is enough.
#
#   BRANCH_REF          The remediation branch, e.g. refs/remotes/origin/security/patch-1-site-2.
#   BASE_REF            The branch the run was dispatched on, e.g. refs/remotes/origin/main.
#   WORKING_DIRECTORY   Where composer.json and composer.lock live, relative to the repository root.
#   PACKAGE, VERSION    What this dispatch moves.
#   PATCH_ID            The Phone Home patch.
#
# A branch is adopted only when all of these hold:
#
#   * It is exactly one commit ahead of the base, and that commit has a single parent that is on the
#     base. The base may have moved on since; the commit's own change is what is checked below.
#   * That commit changes only composer.json, composer.lock and YAML under config/project inside
#     WORKING_DIRECTORY, as regular files, adding or modifying them and deleting nothing. This is
#     the allowlist the `push` job applies to what it commits.
#   * Its message is exactly the one the `push` job writes for this dispatch's package, version and
#     patch.
#
# Prints the branch's head commit and exits 0 when it may be adopted. Otherwise prints nothing on
# stdout, writes one line per reason to stderr, and exits 1. The caller decides what to do then.

set -euo pipefail

: "${BRANCH_REF:?BRANCH_REF is required}" "${BASE_REF:?BASE_REF is required}"
: "${WORKING_DIRECTORY:=.}" "${PACKAGE:?PACKAGE is required}" "${VERSION:?VERSION is required}" "${PATCH_ID:?PATCH_ID is required}"

reasons=()
refuse() {
    reasons+=("$1")
}

head="$(git rev-parse --verify --quiet "${BRANCH_REF}^{commit}" || true)"
base="$(git rev-parse --verify --quiet "${BASE_REF}^{commit}" || true)"
if [ -z "$head" ] || [ -z "$base" ]; then
    echo "The branch or the base it should be on could not be read." >&2
    exit 1
fi

# The working directory as a path prefix, spelled as the `check` job spells the lock file's path.
dir="${WORKING_DIRECTORY#./}"
dir="${dir%/}"
if [ -z "$dir" ] || [ "$dir" = "." ]; then
    prefix=""
else
    prefix="${dir}/"
fi

ahead="$(git rev-list --count "${base}..${head}")"
if [ "$ahead" != "1" ]; then
    refuse "It is ${ahead} commits ahead of the base, not exactly one."
fi

read -r -a parents <<< "$(git rev-list --parents -n 1 "$head" | cut -d' ' -f2-)"
if [ "${#parents[@]}" -ne 1 ]; then
    refuse "Its head commit has ${#parents[@]} parents, not exactly one."
elif ! git merge-base --is-ancestor "${parents[0]}" "$base"; then
    refuse "Its head commit is not based on the base branch."
fi

# Every entry the head commit changes, with its new mode and status, against its first parent.
if [ "${#parents[@]}" -ge 1 ]; then
    while IFS= read -r -d '' meta && IFS= read -r -d '' path; do
        mode="$(printf '%s' "$meta" | cut -d' ' -f2)"
        status="$(printf '%s' "$meta" | cut -d' ' -f5)"
        file="${path#"$prefix"}"
        allowed=0
        if [ "$file" != "$path" ] || [ -z "$prefix" ]; then
            case "$file" in
                composer.json|composer.lock) allowed=1 ;;
                *)
                    if [[ "$file" =~ ^config/project/[A-Za-z0-9_./-]+\.ya?ml$ ]] && [[ "/$file/" != */../* ]]; then
                        allowed=1
                    fi
                    ;;
            esac
        fi
        if [ "$allowed" != "1" ]; then
            refuse "It changes ${path}, which a remediation does not commit."
        elif [ "$status" != "A" ] && [ "$status" != "M" ]; then
            refuse "It deletes or retypes ${path}."
        elif [ "$mode" != "100644" ]; then
            refuse "It commits ${path} as something other than a regular file."
        fi
    done < <(git diff-tree -r -z --no-renames --no-commit-id --raw "${parents[0]}" "$head")
fi

expected="Security: ${PACKAGE} to ${VERSION} (Phone Home patch ${PATCH_ID})"
message="$(git log -1 --format=%B "$head")"
# git log adds a trailing newline; the message itself must be the one line the push job writes.
message="${message%$'\n'}"
if [ "$message" != "$expected" ]; then
    refuse "Its commit message is not \"${expected}\"."
fi

if [ "${#reasons[@]}" -gt 0 ]; then
    printf '%s\n' "${reasons[@]}" >&2
    exit 1
fi

printf '%s' "$head"
