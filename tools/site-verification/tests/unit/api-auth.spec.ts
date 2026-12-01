import { chromium, expect, test } from '@playwright/test';
import { createServer, type IncomingMessage, type RequestListener, type Server } from 'node:http';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { cfAccessHeaders, continueWithAccess } from '../../src/access';
import { dashboardOriginError, dashboardToken, siteAccessHeaders, siteBindingError } from '../../src/config';
import { bundlePaths, fetchReport, isAbort, postArtifact, USER_AGENT } from '../../src/manifest';

test('the plugin API receives both staging basic auth and the Phone Home token', async () => {
    let received: IncomingMessage['headers'] = {};
    const server = createServer((request, response) => {
        received = request.headers;
        if (request.headers.authorization !== `Basic ${Buffer.from('staging:password').toString('base64')}`) {
            response.writeHead(401).end();
            return;
        }
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ verification: {
            schema_version: 1, supported: true, enabled: true, valid: true, errors: [],
            pages: [{ id: 'home', path: '/', assert: { visible: 'h1' } }],
        } }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const address = server.address();
        if (address === null || typeof address === 'string') throw new Error('No server address');
        const report = await fetchReport(`http://127.0.0.1:${address.port}`, 'site-token', false, siteAccessHeaders({ basicAuth: { username: 'staging', password: 'password' }, cfAccess: null }));
        expect(isAbort(report)).toBe(false);
        expect(received['x-auth-token']).toBe('site-token');
        expect(received['user-agent']).toBe(USER_AGENT);
    } finally {
        await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
});

test('the runner names itself and its release in the User-Agent of the requests it makes', () => {
    const version = JSON.parse(readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8')).version;

    // Cloudflare challenges a request without one from a datacenter address, which no WAF rule skips.
    expect(USER_AGENT).toBe(`phone-home-site-verification/${version}`);
});

test('a screenshot posted to the dashboard carries the runner\'s User-Agent', async () => {
    let received: IncomingMessage['headers'] = {};
    const dashboard = createServer((request, response) => {
        received = request.headers;
        request.resume();
        request.on('end', () => response.writeHead(201, { 'Content-Type': 'application/json' }).end('{}'));
    });
    await new Promise<void>((resolve) => dashboard.listen(0, '127.0.0.1', resolve));
    const file = join(tmpdir(), `phv-artifact-${process.pid}.png`);
    writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    try {
        const address = dashboard.address();
        if (address === null || typeof address === 'string') throw new Error('No server address');
        const posted = await postArtifact(`http://127.0.0.1:${address.port}`, 1, 'site-token', { page: 'home', variant: 'actual', file }, false);
        expect(posted.status).toBe(201);
        expect(received['user-agent']).toBe(USER_AGENT);
        expect(received['x-auth-token']).toBe('site-token');
    } finally {
        rmSync(file, { force: true });
        await new Promise<void>((resolve, reject) => dashboard.close((error) => error ? reject(error) : resolve()));
    }
});

const runner = new URL('../../', import.meta.url).pathname;
const BASIC = `Basic ${Buffer.from('staging:password').toString('base64')}`;
const MANIFEST = JSON.stringify({ verification: {
    schema_version: 1, supported: true, enabled: true, valid: true, errors: [],
    pages: [{ id: 'home', path: '/', assert: { visible: 'h1' } }],
} });

async function listen(handler: RequestListener, host = '127.0.0.1'): Promise<{ server: Server; port: number }> {
    const server = createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, host, resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('No server address');

    return { server, port: address.port };
}

async function close(server: Server): Promise<void> {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

/**
 * Loads the capture config, which reads the manifest and asks the dashboard whether a baseline is
 * already held, and returns the headers the plugin API and the dashboard each received.
 */
async function loadCaptureConfig(options: { separateApi: boolean; env: Record<string, string> }) {
    const api: IncomingMessage['headers'][] = [];
    const dashboard: IncomingMessage['headers'][] = [];
    const site = await listen((request, response) => {
        api.push(request.headers);
        response.setHeader('Content-Type', 'application/json');
        response.end(MANIFEST);
    });
    const phoneHome = await listen((request, response) => {
        dashboard.push(request.headers);
        response.writeHead(404).end();
    });
    const apiOrigin = `http://127.0.0.1:${site.port}`;
    // The same server under another name is another origin, as a separate API host would be.
    const origin = options.separateApi ? `http://localhost:${site.port}` : apiOrigin;
    const runId = `auth-test-${process.pid}-${options.separateApi}-${Object.keys(options.env).join('-')}`;
    const bundle = join(runner, 'runs', new URL(origin).host.replace(/[^a-z0-9.-]/gi, '_'), runId);
    mkdirSync(bundle, { recursive: true });
    const unstored = join(bundle, 'baseline-unstored.txt');
    writeFileSync(unstored, 'Previous upload failed');
    try {
        await promisify(execFile)(process.execPath, ['node_modules/playwright/cli.js', 'test', '--list'], {
            cwd: runner,
            env: {
                ...process.env,
                PHV_BUNDLE_OWNER: undefined,
                PHV_MODE: 'capture', PHV_RUN_ID: runId, PHV_ORIGIN: origin, PHV_API_ORIGIN: apiOrigin,
                PHV_TOKEN: 'site-token', PHV_DASHBOARD_ORIGIN: `http://127.0.0.1:${phoneHome.port}`, PHV_REPLACE: '0',
                ...options.env,
            },
            timeout: 15_000,
        });

        const abortFile = bundlePaths(bundle).abort;

        return {
            api,
            dashboard,
            unstoredCleared: !existsSync(unstored),
            pending: existsSync(join(bundle, 'capture.pending.json')),
            abort: existsSync(abortFile) ? (JSON.parse(readFileSync(abortFile, 'utf8')) as { reason: string; detail: string[] }) : null,
        };
    } finally {
        rmSync(bundle, { recursive: true, force: true });
        await close(site.server);
        await close(phoneHome.server);
    }
}

const BASIC_ENV = { PHV_BASIC_AUTH_USER: 'staging', PHV_BASIC_AUTH_PASS: 'password' };
const CF_ENV = { PHV_CF_ACCESS_CLIENT_ID: 'access-id.access', PHV_CF_ACCESS_CLIENT_SECRET: 'access-secret' };

for (const separateApi of [false, true]) {
    test(`capture config ${separateApi ? 'withholds basic auth from a separate API origin' : 'authenticates the API and clears a stale upload failure'}`, async () => {
        const result = await loadCaptureConfig({ separateApi, env: BASIC_ENV });

        expect(result.api).toHaveLength(1);
        expect(result.api[0]['x-auth-token']).toBe('site-token');
        expect(result.api[0]['user-agent']).toBe(USER_AGENT);
        expect(result.api[0].authorization).toBe(separateApi ? undefined : BASIC);
        expect(result.unstoredCleared).toBe(true);
        expect(result.pending).toBe(true);
    });
}

test.describe('basic auth handed over by Phone Home', () => {
    // From 1.2.4 the shared workflow sets PHV_BASIC_AUTH_USER and PHV_BASIC_AUTH_PASS from the
    // token exchange when the repository holds no secrets for them. The runner reads the same two
    // variables either way, so these hold whichever source set them. A password from Phone Home may
    // hold any printable character.
    const env = { PHV_BASIC_AUTH_USER: 'staging-user', PHV_BASIC_AUTH_PASS: 'p@ss:w0rd "%0A" ;&' };
    const header = `Basic ${Buffer.from(`${env.PHV_BASIC_AUTH_USER}:${env.PHV_BASIC_AUTH_PASS}`).toString('base64')}`;

    test('is sent to the plugin API on the site\'s own origin, and never to the Phone Home dashboard', async () => {
        const result = await loadCaptureConfig({ separateApi: false, env });

        expect(result.api).toHaveLength(1);
        expect(result.api[0].authorization).toBe(header);
        expect(result.dashboard).not.toHaveLength(0);
        for (const headers of result.dashboard) {
            expect(headers.authorization).toBeUndefined();
        }
    });

    test('is withheld from a separate API origin and from the dashboard', async () => {
        const result = await loadCaptureConfig({ separateApi: true, env });

        expect(result.api).toHaveLength(1);
        expect(result.api[0].authorization).toBeUndefined();
        for (const headers of result.dashboard) {
            expect(headers.authorization).toBeUndefined();
        }
    });
});

test.describe('the run token', () => {
    test('is what Phone Home is sent when the run holds one, and the site token is used otherwise', () => {
        expect(dashboardToken({ token: 'site-token', runToken: 'run-token' })).toBe('run-token');
        expect(dashboardToken({ token: 'site-token', runToken: null })).toBe('site-token');
    });

    test('goes to the dashboard in place of the site token, which still goes to the plugin API', async () => {
        const result = await loadCaptureConfig({ separateApi: false, env: { PHV_RUN_TOKEN: 'run-token' } });

        expect(result.api).toHaveLength(1);
        expect(result.api[0]['x-auth-token']).toBe('site-token');
        expect(result.dashboard).not.toHaveLength(0);
        for (const headers of result.dashboard) {
            expect(headers['x-auth-token']).toBe('run-token');
        }
    });

    test('is not needed: without one the dashboard is sent the site token, as before', async () => {
        // An empty value is what a workflow publishes when the exchange carried no run token.
        for (const env of [{}, { PHV_RUN_TOKEN: '' }]) {
            const result = await loadCaptureConfig({ separateApi: false, env });

            expect(result.api[0]['x-auth-token']).toBe('site-token');
            expect(result.dashboard).not.toHaveLength(0);
            for (const headers of result.dashboard) {
                expect(headers['x-auth-token']).toBe('site-token');
            }
        }
    });

    /**
     * A whole capture against a stand-in site and a stand-in Phone Home that accepts the result and
     * the baseline, so every request the runner makes in a real run is seen: the manifest read and
     * the page render on the site, and the baseline check, the result, the baseline upload and its
     * seal on the dashboard.
     */
    test('reaches every dashboard request of a capture run and never the site', async () => {
        const site: { path: string; token: string | undefined }[] = [];
        const dashboard: { method: string; path: string; token: string | undefined }[] = [];
        const siteServer = await listen((request, response) => {
            site.push({ path: request.url ?? '', token: request.headers['x-auth-token'] as string | undefined });
            if (request.url === '/actions/phonehome/api') {
                response.setHeader('Content-Type', 'application/json');
                response.end(MANIFEST);
                return;
            }
            response.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><h1>Home</h1>');
        });
        const phoneHome = await listen((request, response) => {
            dashboard.push({ method: request.method ?? '', path: request.url ?? '', token: request.headers['x-auth-token'] as string | undefined });
            request.resume();
            request.on('end', () => {
                response.setHeader('Content-Type', 'application/json');
                const path = request.url ?? '';
                if (request.method === 'GET' && path.startsWith('/api/verification-baselines/')) {
                    response.writeHead(404).end('{}');
                } else if (path === '/api/verification-runs') {
                    response.writeHead(201).end(JSON.stringify({ id: 1 }));
                } else if (path === '/api/verification-baselines') {
                    response.writeHead(201).end(JSON.stringify({ id: 5 }));
                } else if (path.startsWith('/api/verification-baselines/5/files')) {
                    response.writeHead(201).end('{}');
                } else if (path === '/api/verification-baselines/5/seal') {
                    response.writeHead(200).end('{}');
                } else {
                    response.writeHead(404).end('{}');
                }
            });
        });
        const origin = `http://127.0.0.1:${siteServer.port}`;
        const runId = `run-token-${process.pid}`;
        const bundle = join(runner, 'runs', new URL(origin).host.replace(/[^a-z0-9.-]/gi, '_'), runId);
        try {
            const run = await promisify(execFile)(process.execPath, ['node_modules/playwright/cli.js', 'test'], {
                cwd: runner,
                env: {
                    ...process.env,
                    PHV_BUNDLE_OWNER: undefined,
                    PHV_MODE: 'capture', PHV_RUN_ID: runId, PHV_ORIGIN: origin, PHV_API_ORIGIN: '',
                    PHV_TOKEN: 'site-token', PHV_RUN_TOKEN: 'run-token',
                    PHV_DASHBOARD_ORIGIN: `http://127.0.0.1:${phoneHome.port}`, PHV_REPLACE: '0', PHV_STABILITY_SAMPLES: '1',
                },
                timeout: 60_000,
            }).catch((error: { stdout: string; stderr: string }) => error);

            expect(run.stdout, run.stderr).toContain('capture: PASSED');
            expect(dashboard.map((request) => `${request.method} ${request.path}`)).toEqual(expect.arrayContaining([
                `GET /api/verification-baselines/${runId}`,
                'POST /api/verification-runs',
                'POST /api/verification-baselines',
                'POST /api/verification-baselines/5/seal',
            ]));
            for (const request of dashboard) {
                expect(request.token, `${request.method} ${request.path}`).toBe('run-token');
            }
            expect(site.some((request) => request.path === '/actions/phonehome/api' && request.token === 'site-token')).toBe(true);
            for (const request of site) {
                expect(request.token, request.path).not.toBe('run-token');
            }
        } finally {
            rmSync(bundle, { recursive: true, force: true });
            await close(siteServer.server);
            await close(phoneHome.server);
        }
    });
});

test('every call to Phone Home in the runner takes its token from dashboardToken, and every call to the site takes the site token', () => {
    // The capture run above sees the dashboard calls a capture makes. A comparison also pulls the
    // baseline and posts screenshots, so the call sites themselves are read to cover those too.
    const sources = ['src/reporter.ts', 'playwright.config.ts'].map((file) => readFileSync(join(runner, file), 'utf8')).join('\n');
    const calls = (name: string) => [...sources.matchAll(new RegExp(`\\b${name}\\(([\\s\\S]*?)\\);`, 'g'))].map((match) => match[1]);

    for (const name of ['reportRun', 'pushBaseline', 'baselineExists', 'pullBaseline', 'postArtifact']) {
        expect(calls(name), name).not.toHaveLength(0);
        for (const args of calls(name)) {
            expect(args, name).toMatch(/dashboardToken\((?:this\.)?config\)/);
            expect(args, name).not.toMatch(/config\.token\b/);
        }
    }
    expect(calls('fetchReport')).not.toHaveLength(0);
    for (const args of calls('fetchReport')) {
        expect(args).toContain('config.token');
        expect(args).not.toContain('dashboardToken');
    }
});

test.describe('the site Phone Home named', () => {
    test('accepts an origin on exactly its host, whatever the trailing slash or path', () => {
        // The live callers' origins against the sites Phone Home holds for them.
        for (const [origin, site] of [
            ['https://zaengle.com', 'https://zaengle.com/'],
            ['https://staging.zaengle.com', 'https://staging.zaengle.com/'],
            ['https://garbanzo.work', 'https://garbanzo.work'],
            ['https://garbanzo.work', 'https://GARBANZO.work/some/path'],
            ['https://example.com:8443', 'https://example.com:8443/'],
            ['https://example.com:443', 'https://example.com'],
        ]) {
            expect(siteBindingError(origin, origin, site), `${origin} for ${site}`).toBeNull();
        }
    });

    test('refuses an origin on another host, scheme or port, and compares www exactly', () => {
        for (const [origin, site] of [
            ['https://elsewhere.example', 'https://staging.example/'],
            ['https://staging.example.attacker.example', 'https://staging.example/'],
            ['https://www.zaengle.com', 'https://zaengle.com/'],
            ['https://zaengle.com', 'https://www.zaengle.com/'],
            ['http://staging.example', 'https://staging.example/'],
            ['https://staging.example', 'http://staging.example/'],
            ['https://staging.example:8443', 'https://staging.example/'],
            ['https://staging.example', 'not a url'],
        ]) {
            expect(siteBindingError(origin, origin, site), `${origin} for ${site}`).not.toBeNull();
        }
    });

    test('holds a separate API origin to the same host', () => {
        expect(siteBindingError('https://staging.example', 'https://staging.example', 'https://staging.example/')).toBeNull();
        expect(siteBindingError('https://staging.example', 'https://api.example', 'https://staging.example/')).toContain('The API origin');
        expect(siteBindingError('https://staging.example', 'http://staging.example', 'https://staging.example/')).toContain('The API origin');
    });

    async function loadWithSite(env: Record<string, string>) {
        const requests: string[] = [];
        const server = await listen((request, response) => {
            requests.push(request.url ?? '');
            response.writeHead(404).end();
        });
        const runId = `binding-${process.pid}-${Object.values(env).join('-').replace(/[^a-z0-9]/gi, '_')}`;
        try {
            const result = await new Promise<{ status: number; stderr: string; stdout: string }>((resolve) => {
                execFile(process.execPath, ['node_modules/playwright/cli.js', 'test', '--list'], {
                    cwd: runner,
                    env: {
                        ...process.env,
                        PHV_BUNDLE_OWNER: undefined,
                        PHV_MODE: 'capture', PHV_RUN_ID: runId, PHV_TOKEN: 'site-token', PHV_REPLACE: '0',
                        PHV_DASHBOARD_ORIGIN: `http://127.0.0.1:${server.port}`,
                        ...Object.fromEntries(Object.entries(env).map(([key, value]) => [key, value.replace('{port}', String(server.port))])),
                    },
                    timeout: 15_000,
                }, (error, stdout, stderr) => resolve({ status: error ? 1 : 0, stdout, stderr }));
            });

            return { ...result, requests };
        } finally {
            for (const origin of Object.values(env).filter((value) => value.startsWith('http'))) {
                try {
                    rmSync(join(runner, 'runs', new URL(origin.replace('{port}', String(server.port))).host.replace(/[^a-z0-9.-]/gi, '_'), runId), { recursive: true, force: true });
                } catch {
                    // Not a URL the runner would have made a bundle for.
                }
            }
            await close(server.server);
        }
    }

    test('a run whose origin is not the named site stops before anything is sent anywhere', async () => {
        // The stand-in serves as both the dashboard and the origin being rendered; nothing may reach it.
        for (const env of [
            { PHV_ORIGIN: 'http://127.0.0.1:{port}', PHV_SITE_URL: 'https://staging.example/' },
            { PHV_ORIGIN: 'https://staging.example', PHV_API_ORIGIN: 'http://127.0.0.1:{port}', PHV_SITE_URL: 'https://staging.example/' },
        ]) {
            const result = await loadWithSite(env);

            expect(result.status, JSON.stringify(env)).toBe(1);
            expect(result.stdout + result.stderr).toContain('Refusing to run');
            expect(result.requests).toEqual([]);
        }
    });

    test('a run whose origin is the named site starts', async () => {
        // Nothing listens on the origin, so the manifest read fails and the run would end inconclusive,
        // but the configuration is accepted and the dashboard is asked about the baseline.
        const result = await loadWithSite({ PHV_ORIGIN: 'https://127.0.0.1:1', PHV_SITE_URL: 'https://127.0.0.1:1/' });

        expect(result.stdout + result.stderr).not.toContain('Refusing to run');
        expect(result.requests.some((path) => path.startsWith('/api/verification-baselines/'))).toBe(true);
    });

    test('a run with no named site, as with the repository\'s own token, is not held to one', async () => {
        const result = await loadWithSite({ PHV_ORIGIN: 'http://127.0.0.1:1' });

        expect(result.stdout + result.stderr).not.toContain('Refusing to run');
        expect(result.requests.some((path) => path.startsWith('/api/verification-baselines/'))).toBe(true);
    });
});

test('the dashboard must be https, except on this machine', () => {
    for (const ok of ['https://phone-home.example', 'http://localhost:8080', 'http://127.0.0.1:9000']) {
        expect(dashboardOriginError(ok), ok).toBeNull();
    }
    for (const bad of ['http://phone-home.example', 'http://localhost.example', 'ftp://phone-home.example', 'not a url']) {
        expect(dashboardOriginError(bad), bad).not.toBeNull();
    }
});

test.describe('a Cloudflare Access service token', () => {
    test('is sent to the plugin API on the site origin', async () => {
        const result = await loadCaptureConfig({ separateApi: false, env: CF_ENV });

        expect(result.api[0]['cf-access-client-id']).toBe('access-id.access');
        expect(result.api[0]['cf-access-client-secret']).toBe('access-secret');
        expect(result.api[0]['x-auth-token']).toBe('site-token');
    });

    test('is not sent when it is not configured', async () => {
        const result = await loadCaptureConfig({ separateApi: false, env: {} });

        expect(result.api[0]['cf-access-client-id']).toBeUndefined();
        expect(result.api[0]['cf-access-client-secret']).toBeUndefined();
    });

    test('is not sent to a separate API origin', async () => {
        const result = await loadCaptureConfig({ separateApi: true, env: CF_ENV });

        expect(result.api[0]['x-auth-token']).toBe('site-token');
        expect(result.api[0]['cf-access-client-id']).toBeUndefined();
        expect(result.api[0]['cf-access-client-secret']).toBeUndefined();
    });

    test('is never sent to the Phone Home dashboard', async () => {
        const result = await loadCaptureConfig({ separateApi: false, env: { ...CF_ENV, ...BASIC_ENV } });

        expect(result.dashboard).not.toHaveLength(0);
        for (const headers of result.dashboard) {
            expect(headers['user-agent']).toBe(USER_AGENT);
            expect(headers['cf-access-client-id']).toBeUndefined();
            expect(headers['cf-access-client-secret']).toBeUndefined();
            expect(headers.authorization).not.toBe(BASIC);
        }
    });

    test('and basic auth are both sent when both are configured', async () => {
        const result = await loadCaptureConfig({ separateApi: false, env: { ...CF_ENV, ...BASIC_ENV } });

        expect(result.api[0].authorization).toBe(BASIC);
        expect(result.api[0]['cf-access-client-id']).toBe('access-id.access');
        expect(result.api[0]['cf-access-client-secret']).toBe('access-secret');
    });

    test('is refused as the run\'s outcome when only half of it is set', async () => {
        // Refused as an abort the result and the dashboard carry, not thrown at config load, where
        // a CI run dies before there is anything to report.
        const result = await loadCaptureConfig({ separateApi: false, env: { PHV_CF_ACCESS_CLIENT_ID: 'access-id.access' } });

        expect(result.abort).toEqual({
            reason: 'misconfigured',
            detail: ['Only PHV_CF_ACCESS_CLIENT_ID was set. PHV_CF_ACCESS_CLIENT_ID and PHV_CF_ACCESS_CLIENT_SECRET must be set together.'],
        });
        expect(result.api).toHaveLength(0);
    });

    test('reaches the site\'s own pages and assets in a capture run, and nothing of the site\'s reaches a third party', async () => {
        const seen: { path: string; id: string | undefined }[] = [];
        const elsewhere: IncomingMessage['headers'][] = [];
        // A third-party host on loopback, which Chromium refuses to a fulfilled page unless the
        // runner lifts that check. It challenges for basic auth, which must not be answered with
        // staging's credentials. The iframe is what shows it: Chromium never answers a challenge
        // for a cross-origin image, but it does for a frame.
        const third = await listen((request, response) => {
            elsewhere.push(request.headers);
            if (request.headers.authorization === undefined) {
                response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="cdn"' }).end();
                return;
            }
            response.writeHead(200, { 'Content-Type': 'image/svg+xml' }).end('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>');
        });
        const site = await listen((request, response) => {
            const id = request.headers['cf-access-client-id'] as string | undefined;
            seen.push({ path: request.url ?? '', id });
            if (request.url === '/actions/phonehome/api') {
                response.setHeader('Content-Type', 'application/json');
                response.end(MANIFEST);
                return;
            }
            // Access answers a request without the token with its login page.
            if (id !== 'access-id.access') {
                response.writeHead(403, { 'Content-Type': 'text/html' }).end('<!doctype html><p>Sign in with Cloudflare Access</p>');
                return;
            }
            if (request.url === '/logo.svg') {
                response.writeHead(200, { 'Content-Type': 'image/svg+xml' }).end('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>');
                return;
            }
            response.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><h1>Home</h1><img src="/logo.svg"><img src="http://127.0.0.1:${third.port}/badge.svg"><iframe src="http://127.0.0.1:${third.port}/embed"></iframe>`);
        }, 'localhost');
        const origin = `http://localhost:${site.port}`;
        const runId = `auth-browser-${process.pid}`;
        const bundle = join(runner, 'runs', new URL(origin).host.replace(/[^a-z0-9.-]/gi, '_'), runId);
        try {
            const run = await promisify(execFile)(process.execPath, ['node_modules/playwright/cli.js', 'test'], {
                cwd: runner,
                env: {
                    ...process.env,
                    PHV_BUNDLE_OWNER: undefined,
                    PHV_MODE: 'capture', PHV_RUN_ID: runId, PHV_ORIGIN: origin, PHV_API_ORIGIN: '',
                    PHV_TOKEN: 'site-token', PHV_DASHBOARD_ORIGIN: '', PHV_REPLACE: '1', PHV_STABILITY_SAMPLES: '1',
                    ...CF_ENV,
                    ...BASIC_ENV,
                },
                timeout: 60_000,
            }).catch((error: { stdout: string; stderr: string }) => error);

            expect(run.stdout, run.stderr).toContain('capture: PASSED');
            expect(seen.some((request) => request.path === '/')).toBe(true);
            expect(seen.some((request) => request.path === '/logo.svg')).toBe(true);
            expect(seen.every((request) => request.id === 'access-id.access')).toBe(true);
            expect(elsewhere).not.toHaveLength(0);
            for (const headers of elsewhere) {
                expect(headers['cf-access-client-id']).toBeUndefined();
                expect(headers['cf-access-client-secret']).toBeUndefined();
                expect(headers.authorization).toBeUndefined();
            }
        } finally {
            rmSync(bundle, { recursive: true, force: true });
            await close(site.server);
            await close(third.server);
        }
    });

    test('goes to one hop on the site at a time, so a redirect off the site never carries it', async () => {
        const seen: { host: string; path: string; id: string | undefined; cookie: string | undefined }[] = [];
        const record = (host: string, request: IncomingMessage) =>
            seen.push({ host, path: request.url ?? '', id: request.headers['cf-access-client-id'] as string | undefined, cookie: request.headers.cookie });
        const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>';
        const third = await listen((request, response) => {
            record('third', request);
            response.writeHead(200, { 'Content-Type': 'image/svg+xml' }).end(svg);
        });
        const site = await listen((request, response) => {
            record('site', request);
            if (request.url === '/transform.svg') {
                // A Craft image transform handed off to a CDN.
                response.writeHead(302, { Location: `http://127.0.0.1:${third.port}/transform.svg` }).end();
                return;
            }
            if (request.url === '/old') {
                // Access sets its cookie on a request it lets through, which carries a same-origin redirect.
                response.writeHead(302, { Location: '/new', 'Set-Cookie': 'CF_Authorization=jwt; Path=/' }).end();
                return;
            }
            response.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><h1>Page</h1><img src="/transform.svg"><img src="http://127.0.0.1:${third.port}/font.svg">`);
        }, 'localhost');
        const origin = `http://localhost:${site.port}`;
        // A fulfilled page has no address space of its own, so Chromium treats it as public and
        // refuses its requests to loopback. A real CDN is not on loopback; this server is.
        const browser = await chromium.launch({ args: ['--disable-features=LocalNetworkAccessChecks'] });
        try {
            const page = await browser.newPage();
            const headers = cfAccessHeaders({ clientId: 'access-id.access', clientSecret: 'access-secret' });
            await page.route('**/*', (route) => new URL(route.request().url()).origin === origin ? continueWithAccess(route, headers) : route.continue());

            await page.goto(`${origin}/`, { waitUntil: 'load' });
            expect(await page.evaluate(() => [...document.images].map((image) => image.naturalWidth))).toEqual([4, 4]);
            await page.goto(`${origin}/old`, { waitUntil: 'load' });
            expect(page.url()).toBe(`${origin}/new`);

            const onSite = seen.filter((request) => request.host === 'site');
            expect(onSite.find((request) => request.path === '/')?.id).toBe('access-id.access');
            expect(onSite.find((request) => request.path === '/transform.svg')?.id).toBe('access-id.access');
            expect(onSite.find((request) => request.path === '/old')?.id).toBe('access-id.access');
            expect(onSite.find((request) => request.path === '/new')?.cookie).toBe('CF_Authorization=jwt');
            expect([...new Set(seen.filter((request) => request.host === 'third').map((request) => request.path))].sort()).toEqual(['/font.svg', '/transform.svg']);
            expect(seen.filter((request) => request.host === 'third').every((request) => request.id === undefined)).toBe(true);
        } finally {
            await browser.close();
            await close(site.server);
            await close(third.server);
        }
    });

    test('says why a request to the site could not be fetched', async () => {
        const site = await listen((request, response) => {
            if (request.url === '/broken.css') {
                request.socket.destroy();
                return;
            }
            response.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><link rel="stylesheet" href="/broken.css"><h1>Page</h1>');
        }, 'localhost');
        const origin = `http://localhost:${site.port}`;
        const logged: string[] = [];
        const browser = await chromium.launch();
        try {
            const page = await browser.newPage();
            const headers = cfAccessHeaders({ clientId: 'access-id.access', clientSecret: 'access-secret' });
            await page.route('**/*', (route) => continueWithAccess(route, headers, (message) => logged.push(message)));

            await page.goto(`${origin}/`, { waitUntil: 'load' });

            expect(logged).toHaveLength(1);
            expect(logged[0]).toContain(`Could not fetch ${origin}/broken.css for the browser: `);
        } finally {
            await browser.close();
            await close(site.server);
        }
    });
});
