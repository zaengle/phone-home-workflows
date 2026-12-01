#!/usr/bin/env bash
#
# Prints the Phone Home token a job should use, obtaining one from Phone Home when the calling
# repository holds none.
#
# A workflow run can prove who it is: GitHub signs it an OIDC token naming the repository, ref,
# run and, when the job declares one, the GitHub environment it runs in. Presented to Phone Home,
# that gets the linked site's token back, so a client repository need not hold a PHONEHOME_TOKEN
# secret at all. A repository that does hold one still wins, because a site can be verified from a
# repository Phone Home has not linked.
#
# The identity token is requested for an audience naming the Phone Home instance it is presented
# to, so a token minted for one instance is not accepted by another. The shared workflows declare
# the caller's `environment` input on every job that runs this script, and Phone Home reads the
# environment from the token to decide which of the repository's sites the run may act for.
#
#   PHV_TOKEN            A token the caller already has. Printed as-is when set, in place of either
#                        token, because no exchange is made.
#   PHV_DASHBOARD_ORIGIN Where Phone Home is.
#   PHV_ORIGIN           The site being rendered. Sent in the exchange body as `origin`, which
#                        Phone Home still reads while sites move to environment-scoped tokens.
#   PHV_OIDC_AUDIENCE    The audience to request, overriding the default. The default is
#                        PHV_DASHBOARD_ORIGIN with any trailing slash removed.
#
# With `--json`, prints Phone Home's whole answer instead of the token alone: the site token, the
# run token and when it expires, the site, and under `cloudflare_access` the Cloudflare Access
# service token the site holds (`client_id` and `client_secret`), or null. A site behind Access keeps
# that token in Phone Home for the same reason it keeps the site token, so a run that proves who it
# is gets both and the client repository holds neither. From 1.2.4 the answer also carries, under
# `basic_auth`, the site's HTTP basic credentials (`username` and `password`) when Phone Home holds
# both, or null. The verification workflow masks them and passes them to the runner only when the
# repository holds no basic-auth secrets of its own. When the caller already holds a token there is
# no exchange, and the answer carries that token alone.
#
# Phone Home answers the exchange with two tokens. `token` is the long-lived site token, which the
# site's plugin API accepts. `run_token` is a short-lived token that Phone Home accepts for this
# run's own requests to it, such as reporting a result or storing a baseline, and that the site
# never sees. A job that needs both must take them from one exchange, because Phone Home accepts
# each identity token only once; `--json` is how a job does that.
#
# The answer must name the site under `site.url`. The verification workflow passes it to the runner
# as PHV_SITE_URL, and the runner refuses to send anything to an origin on another host. An answer
# that names no site is refused here.
#
# PHV_DASHBOARD_ORIGIN must be https, except for localhost or 127.0.0.1 in local work.
#
# With `--run-token`, prints the run token alone, and fails when Phone Home's answer carries none.
# A caller that supplied its own PHV_TOKEN made no exchange and so has no run token: the caller's
# token is printed instead, with a warning that Phone Home will stop accepting it for these
# requests once it requires run tokens.
#
# Needs `id-token: write` on the job, which is what makes ACTIONS_ID_TOKEN_REQUEST_URL exist.

set -euo pipefail

format=token
case "${1:-}" in
    --json) format=json ;;
    --run-token) format=run_token ;;
    '') ;;
    *)
        echo "Unknown option '$1'. Use --json, --run-token or nothing." >&2
        exit 1
        ;;
esac

# Phone Home is reached over https, so no token travels in the clear. Plain http is allowed only for
# a dashboard on this machine, for local work.
if [ -n "${PHV_DASHBOARD_ORIGIN:-}" ]; then
    if ! node -e '
        let u;
        try { u = new URL(process.argv[1]); } catch { process.exit(1); }
        process.exit(u.protocol === "https:" || (u.protocol === "http:" && ["localhost", "127.0.0.1"].includes(u.hostname)) ? 0 : 1);
    ' "$PHV_DASHBOARD_ORIGIN"; then
        echo "::error::The dashboard origin '$PHV_DASHBOARD_ORIGIN' is not an https URL. Phone Home must be reached over https, except at localhost or 127.0.0.1 for local work." >&2
        exit 1
    fi
fi

if [ -n "${PHV_TOKEN:-}" ]; then
    if [ "$format" != "token" ]; then
        echo "::warning::This run uses the Phone Home token the calling repository supplied, so it has no run token, and its requests to Phone Home are made with that site token. They will stop working once Phone Home requires run tokens. Phone Home also names no site for the run, so the runner cannot check that the origin it renders is that site's. Remove the phonehome_token secret from the caller so the run obtains its tokens from Phone Home instead." >&2
    fi
    case "$format" in
        json) node -e 'process.stdout.write(JSON.stringify({ token: process.argv[1] }))' "$PHV_TOKEN" ;;
        *) printf '%s' "$PHV_TOKEN" ;;
    esac
    exit 0
fi

if [ -z "${PHV_DASHBOARD_ORIGIN:-}" ]; then
    echo "No PHONEHOME_TOKEN was given and no dashboard origin is set to obtain one from." >&2
    exit 1
fi

if [ -z "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ] || [ -z "${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-}" ]; then
    echo "No PHONEHOME_TOKEN was given and this job cannot request an identity token; it needs 'id-token: write'." >&2
    exit 1
fi

dashboard="$PHV_DASHBOARD_ORIGIN"
while [ "${dashboard%/}" != "$dashboard" ]; do
    dashboard="${dashboard%/}"
done
audience="${PHV_OIDC_AUDIENCE:-$dashboard}"
# The audience is a URL itself, so it is encoded before it becomes a query parameter.
encoded_audience="$(node -e 'process.stdout.write(encodeURIComponent(process.argv[1]))' "$audience")"

identity="$(curl -sS --fail-with-body -H "Authorization: bearer ${ACTIONS_ID_TOKEN_REQUEST_TOKEN}" \
    "${ACTIONS_ID_TOKEN_REQUEST_URL}&audience=${encoded_audience}" \
    | node -e 'let b="";process.stdin.on("data",c=>b+=c).on("end",()=>{const v=JSON.parse(b).value;if(!v)process.exit(1);process.stdout.write(v)})')"

body="$(node -e 'process.stdout.write(JSON.stringify({ origin: process.argv[1] || null }))' "${PHV_ORIGIN:-}")"

response="$(curl -sS --fail-with-body -X POST "${dashboard}/api/site-tokens" \
    -H "Authorization: Bearer ${identity}" -H 'Content-Type: application/json' -H 'Accept: application/json' \
    -d "$body")" || {
    echo "Phone Home refused to hand this run a site token. Is the repository linked to a site there?" >&2
    exit 1
}

# The answer is checked for a site token whatever was asked for, so a reply that carries none fails
# here rather than reaching a caller as an empty string that only shows up as a 401 later. A reply
# with no run token fails `--run-token` for the same reason, and is passed through by `--json` with
# a warning, because the caller then falls back to the site token for its requests to Phone Home.
printf '%s' "$response" | node -e '
let b = "";
process.stdin.on("data", (c) => b += c).on("end", () => {
    let r;
    try { r = JSON.parse(b); } catch { r = null; }
    if (!r || typeof r.token !== "string" || r.token === "") {
        console.error("Phone Home answered the exchange without a site token.");
        process.exit(1);
    }
    // The site Phone Home named is what the runner holds the origin to, so an answer without one
    // is refused rather than letting a run proceed with nothing to check the origin against.
    if (!r.site || typeof r.site.url !== "string" || r.site.url === "") {
        console.error("Phone Home answered the exchange without naming the site, so the run cannot check where it may send the token.");
        process.exit(1);
    }
    const hasRunToken = typeof r.run_token === "string" && r.run_token !== "";
    switch (process.argv[1]) {
        case "json":
            if (!hasRunToken) {
                console.error("::warning::Phone Home answered the exchange without a run token, so this run makes its requests to Phone Home with the site token. Those requests will stop working once Phone Home requires run tokens.");
            }
            process.stdout.write(JSON.stringify(r));
            break;
        case "run_token":
            if (!hasRunToken) {
                console.error("Phone Home answered the exchange without a run token. It may predate run tokens; use --json to fall back to the site token.");
                process.exit(1);
            }
            process.stdout.write(r.run_token);
            break;
        default:
            process.stdout.write(r.token);
    }
});
' "$format"
