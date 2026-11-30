import { resolve } from 'node:path';
import { cfAccessHeaders } from './access';
import { asCommit } from './deployed';

/**
 * Run configuration, read once from the environment.
 *
 * The origin and the API token are supplied here rather than by the manifest, so that a site can
 * describe what to check without being able to say where the runner points or what credentials it
 * carries.
 */
export type Mode = 'capture' | 'compare';

export interface RunConfig {
    mode: Mode;
    /** Origin the manifest's relative paths resolve against, e.g. https://example.ddev.site */
    origin: string;
    /** Origin of the Phone Home plugin API. Defaults to the site origin. */
    apiOrigin: string;
    /**
     * The site token, which the site's plugin API accepts. Sent to the plugin API and, only when the
     * run holds no run token, to Phone Home.
     */
    token: string;
    /**
     * A short-lived token Phone Home issued for this run, which Phone Home accepts in place of the
     * site token. Never sent to the site. Null when the run made no exchange, as when the caller
     * supplied its own site token, and then Phone Home is sent the site token instead.
     */
    runToken: string | null;
    /** Identifies the frozen bundle. `compare` must be given the id its baseline was captured under. */
    runId: string;
    bundleDir: string;
    /** Replace a bundle that already holds a completed capture. Off unless asked for explicitly. */
    replace: boolean;
    /** Identifies this attempt within the bundle. Resolved once, so every writer agrees on it. */
    attemptId: string;
    /** Accept a self-signed certificate. For a local DDEV origin only; never for a real site. */
    insecureTls: boolean;
    /** Capture the whole scrollable document rather than the viewport. Off by default. */
    fullPage: boolean;
    /** Refuse a full-page capture taller than this, in CSS pixels. */
    maxFullPageHeight: number;
    /** How many times capture renders each page to establish it is reproducible. 1 disables. */
    stabilitySamples: number;
    /**
     * Phone Home's origin, if the finished result should be reported to it. Unset means the result
     * stays local, which is the default: a run is useful on its own and must not depend on a
     * dashboard being reachable.
     */
    dashboardOrigin: string | null;
    /**
     * Accept a self-signed certificate when reporting. Separate from `insecureTls`, which is about
     * the site being rendered: relaxing certificate checking for one must not silently relax it for
     * the other, and the two are commonly different environments.
     */
    dashboardInsecureTls: boolean;
    /**
     * The Phone Home patch this run is verifying, when it is verifying one.
     *
     * Null for a run fired after an ordinary deploy or by hand. The dashboard checks the claim
     * against its own records before trusting it, so this is a hint rather than an assertion.
     */
    patchId: number | null;
    /**
     * HTTP basic credentials for the site being rendered, when it sits behind them.
     *
     * Staging environments commonly do, and staging is the environment this is most useful
     * against. Without these the runner photographs the browser's own auth prompt and reports a
     * missing required element on every page.
     */
    basicAuth: { username: string; password: string } | null;
    /**
     * A Cloudflare Access service token for the site being rendered, when Access sits in front of it.
     *
     * Sent only to the site's own origin, as basic auth is. Access answers every other request
     * with its login page, which the runner would photograph in place of each page.
     */
    cfAccess: { clientId: string; clientSecret: string } | null;
    /** Why `cfAccess` is null although part of a token was given, or null. */
    cfAccessError: string | null;
    /**
     * Whether this comparison is verifying a change that should have reached the site.
     *
     * When set, a comparison against an environment reporting the same Craft and plugin versions
     * as at baseline is inconclusive rather than a pass: it measured the environment as it already
     * was, and a clean result about the old code is the exact thing a remediation must not carry
     * into a pull request as evidence.
     */
    expectChange: boolean;
    /**
     * With `expectChange`: the one package the deploy should have moved, and the version the site
     * must now report it at. Any other package moving is not evidence that this one did.
     */
    expectPackage: string | null;
    expectVersion: string | null;
    /**
     * For a comparison: the `composer.lock` of the commit the environment should now be running.
     * When set, the after side is not captured until the environment reports the versions it
     * records, and a comparison that times out waiting is inconclusive. Unset means no wait, which
     * is right only where something else has already established the deploy finished.
     */
    expectLock: string | null;
    /** What `expectLock` was read from, for the sentence that explains a wait that timed out. */
    expectLockRef: string | null;
    /**
     * The SHA of the commit `expectLock` was read from. When the environment reports the commit it
     * is running, this is what it must report; it decides the wait over any weaker signal.
     */
    expectCommit: string | null;
    /** How long to wait for the environment to report `expectLock`, and how often to ask. */
    deployTimeoutMs: number;
    deployIntervalMs: number;
}

/**
 * The Cloudflare Access service token, or why half of one was given.
 *
 * Half a token is refused rather than ignored. A secret missing from one workflow would otherwise
 * surface as Access's login page on every page, an inconclusive run that never names the cause.
 * The refusal is returned rather than thrown, so the run can report it as its outcome.
 */
function cfAccessToken(): { token: { clientId: string; clientSecret: string } | null; error: string | null } {
    const clientId = process.env.PHV_CF_ACCESS_CLIENT_ID?.trim() ?? '';
    const clientSecret = process.env.PHV_CF_ACCESS_CLIENT_SECRET?.trim() ?? '';

    if (clientId === '' && clientSecret === '') {
        return { token: null, error: null };
    }

    if (clientId === '' || clientSecret === '') {
        return {
            token: null,
            error: `Only ${clientId === '' ? 'PHV_CF_ACCESS_CLIENT_SECRET' : 'PHV_CF_ACCESS_CLIENT_ID'} was set. PHV_CF_ACCESS_CLIENT_ID and PHV_CF_ACCESS_CLIENT_SECRET must be set together.`,
        };
    }

    return { token: { clientId, clientSecret }, error: null };
}

/**
 * The headers that get a request past whatever guards the site: basic auth, a Cloudflare Access
 * service token, or both. They belong to the site's origin and must never be sent anywhere else.
 */
export function siteAccessHeaders(config: Pick<RunConfig, 'basicAuth' | 'cfAccess'>): Record<string, string> {
    return {
        ...(config.basicAuth === null ? {} : { Authorization: `Basic ${Buffer.from(`${config.basicAuth.username}:${config.basicAuth.password}`).toString('base64')}` }),
        ...(config.cfAccess === null ? {} : cfAccessHeaders(config.cfAccess)),
    };
}

/**
 * The token to send with a request to Phone Home: the run token when the run holds one, otherwise
 * the site token.
 *
 * Every request to the dashboard takes its token from here, and every request to the site's plugin
 * API takes `config.token` directly, so the run token can never reach the site and the site token
 * reaches Phone Home only when there is no run token to send in its place.
 */
export function dashboardToken(config: Pick<RunConfig, 'token' | 'runToken'>): string {
    return config.runToken ?? config.token;
}

/**
 * Why the run may not send its credentials to `origin` and `apiOrigin`, or null when it may.
 *
 * `siteUrl` is the site Phone Home named when it handed the run its token. The token belongs to that
 * site, so both origins must be https on exactly its host and port. Hosts are compared exactly:
 * `www.example.com` and `example.com` are different sites, and a trailing slash or a path on any of
 * the three makes no difference. A separate `apiOrigin` is held to the same rule, so it cannot carry
 * the token to another host either.
 */
export function siteBindingError(origin: string, apiOrigin: string, siteUrl: string): string | null {
    let site: URL;
    try {
        site = new URL(siteUrl);
    } catch {
        return `Phone Home named the site as "${siteUrl}", which is not a URL, so the run cannot check where it may send the token.`;
    }

    const check = (name: string, value: string): string | null => {
        let target: URL;
        try {
            target = new URL(value);
        } catch {
            return `${name} "${value}" is not a URL.`;
        }
        if (target.protocol !== 'https:' || site.protocol !== 'https:') {
            return `${name} ${target.origin} and the site Phone Home named, ${site.origin}, must both be https.`;
        }
        if (target.host !== site.host) {
            return `${name} ${target.origin} is not the site Phone Home named for this run, ${site.origin}. The token is only sent to that site's own host.`;
        }

        return null;
    };

    const originError = check('The origin', origin);
    if (originError !== null) {
        return originError;
    }

    return apiOrigin === origin ? null : check('The API origin', apiOrigin);
}

/**
 * Why the dashboard origin is refused, or null. Phone Home is reached over https; plain http is
 * allowed only on this machine, for local work.
 */
export function dashboardOriginError(dashboardOrigin: string): string | null {
    let target: URL;
    try {
        target = new URL(dashboardOrigin);
    } catch {
        return `PHV_DASHBOARD_ORIGIN "${dashboardOrigin}" is not a URL.`;
    }
    if (target.protocol === 'https:' || (target.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(target.hostname))) {
        return null;
    }

    return `PHV_DASHBOARD_ORIGIN ${target.origin} is not https. Phone Home must be reached over https, except at localhost or 127.0.0.1 for local work.`;
}

function required(name: string): string {
    const value = process.env[name];

    if (!value || value.trim() === '') {
        throw new Error(`${name} is required.`);
    }

    return value.trim();
}

let cached: RunConfig | null = null;

/**
 * Resolves the attempt id once per run rather than once per caller.
 *
 * This is read by the config, the spec and the reporter, and Playwright loads all three again in
 * each worker. Generating a timestamp at every call scatters one run's evidence across several
 * directories, so the first caller publishes the id into the environment, which workers inherit.
 */
function attemptId(mode: Mode): string {
    if (!process.env.PHV_ATTEMPT_ID) {
        process.env.PHV_ATTEMPT_ID = `${mode}-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    }

    return process.env.PHV_ATTEMPT_ID;
}

export function runConfig(): RunConfig {
    if (cached !== null) {
        return cached;
    }

    const mode = (process.env.PHV_MODE ?? 'capture') as Mode;

    if (mode !== 'capture' && mode !== 'compare') {
        throw new Error(`PHV_MODE must be "capture" or "compare", got "${mode}".`);
    }

    const origin = required('PHV_ORIGIN').replace(/\/+$/, '');

    // A compare run must reuse the baseline it was captured against. Generating an id here would
    // silently start a new bundle and compare a run against itself.
    const runId = mode === 'capture' ? (process.env.PHV_RUN_ID ?? new Date().toISOString().replace(/[:.]/g, '-')) : required('PHV_RUN_ID');

    // Bundles are namespaced by the site's host. The runner directory is commonly shared -- one
    // checkout of this repository is mounted into more than one project -- so a bare run id like
    // "local" would otherwise let one site's baseline sit where another site's run expects to find
    // it, and a comparison across the two would look like an ordinary pass.
    const cfAccess = cfAccessToken();
    // A workflow passes this input through even when the caller left it empty, so an empty
    // string means "same as the site", not "the empty origin".
    const apiOrigin = (process.env.PHV_API_ORIGIN || origin).replace(/\/+$/, '');
    const dashboardOrigin = process.env.PHV_DASHBOARD_ORIGIN?.replace(/\/+$/, '') || null;

    // Checked before anything is sent anywhere. A run that holds no named site, such as a local run
    // or one given the repository's own token, skips the binding; the token step warned about that.
    const refusal = (dashboardOrigin === null ? null : dashboardOriginError(dashboardOrigin))
        ?? (process.env.PHV_SITE_URL?.trim() ? siteBindingError(origin, apiOrigin, process.env.PHV_SITE_URL.trim()) : null);
    if (refusal !== null) {
        throw new Error(`Refusing to run: ${refusal}`);
    }

    const siteKey = new URL(origin).host.replace(/[^a-z0-9.-]/gi, '_');

    cached = {
        mode,
        origin,
        apiOrigin,
        token: required('PHV_TOKEN'),
        // A workflow can publish an empty value when the exchange carried no run token, so an empty
        // string means "none", not "the empty token".
        runToken: process.env.PHV_RUN_TOKEN?.trim() || null,
        runId,
        insecureTls: process.env.PHV_INSECURE_TLS === '1',
        fullPage: process.env.PHV_FULL_PAGE === '1',
        maxFullPageHeight: Number(process.env.PHV_MAX_FULL_PAGE_HEIGHT ?? 20_000),
        // Five, not two. A page that renders two distinct ways across eight loads -- which a real
        // one on this pilot does -- passes a two-sample check most of the time, and then produces
        // a spurious change weeks later when nobody is expecting it.
        stabilitySamples: Math.max(1, Number(process.env.PHV_STABILITY_SAMPLES ?? 5)),
        replace: process.env.PHV_REPLACE === '1',
        dashboardOrigin,
        dashboardInsecureTls: process.env.PHV_DASHBOARD_INSECURE_TLS === '1',
        patchId: Number.isInteger(Number(process.env.PHV_PATCH_ID)) && process.env.PHV_PATCH_ID ? Number(process.env.PHV_PATCH_ID) : null,
        basicAuth: process.env.PHV_BASIC_AUTH_USER
            ? { username: process.env.PHV_BASIC_AUTH_USER, password: process.env.PHV_BASIC_AUTH_PASS ?? '' }
            : null,
        cfAccess: cfAccess.token,
        cfAccessError: cfAccess.error,
        expectChange: process.env.PHV_EXPECT_CHANGE === '1',
        expectPackage: process.env.PHV_EXPECT_PACKAGE?.trim() || null,
        expectVersion: process.env.PHV_EXPECT_VERSION?.trim() || null,
        // Resolved once against the directory the run started in, so a relative path names the
        // same file in every worker.
        expectLock: process.env.PHV_EXPECT_LOCK?.trim() ? resolve(process.env.PHV_EXPECT_LOCK.trim()) : null,
        expectLockRef: process.env.PHV_EXPECT_LOCK_REF?.trim() || null,
        // Anything that is not a SHA is treated as absent rather than as a commit nothing could
        // ever match. One definition of a SHA, shared with the wait that compares against it.
        expectCommit: asCommit(process.env.PHV_EXPECT_COMMIT),
        deployTimeoutMs: Math.max(0, Number(process.env.PHV_DEPLOY_TIMEOUT ?? 900)) * 1000,
        deployIntervalMs: Math.max(1, Number(process.env.PHV_DEPLOY_INTERVAL ?? 15)) * 1000,
        // Resolved here rather than at each use. Two callers each defaulting to Date.now() disagree
        // by a millisecond and quietly write one run's evidence into two directories.
        attemptId: attemptId(mode),
        bundleDir: new URL(`../runs/${siteKey}/${runId}/`, import.meta.url).pathname,
    };

    return cached;
}
