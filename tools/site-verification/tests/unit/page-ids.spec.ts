import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { createServer, type RequestListener, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { bundlePaths, fetchReport, findArtifacts, isAbort, isSafePageId, isSafeSnapshotName, pageIdErrors, pullBaseline } from '../../src/manifest';

/**
 * Page ids become file names in the bundle and the snapshot directory, so only a small, fixed form
 * is accepted, and each id must be unique. Names read back from the dashboard or from disk are held
 * to the same form before they are used in a path.
 */
async function serve(handler: RequestListener): Promise<{ server: Server; origin: string }> {
    const server = createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('No server address');

    return { server, origin: `http://127.0.0.1:${address.port}` };
}

const page = (id: unknown) => ({ id, path: '/', assert: { visible: 'h1' } });

test.describe('page ids', () => {
    test('letters, digits, hyphens and underscores up to 64 characters are accepted', () => {
        for (const id of ['home', 'about-us', 'news_2026', 'A', '0-start', 'a'.repeat(64)]) {
            expect(isSafePageId(id), id).toBe(true);
        }
    });

    test('anything else is refused', () => {
        for (const id of ['', '-home', '_home', 'a'.repeat(65), '../home', 'a/b', 'a.b', 'a b', 'home\n', 'héllo', '..', 'a\\b', 1, null, undefined]) {
            expect(isSafePageId(id), String(id)).toBe(false);
        }
    });

    test('pageIdErrors names each page that is refused, and each repeated id', () => {
        expect(pageIdErrors([page('home'), page('about')])).toEqual([]);

        const errors = pageIdErrors([page('home'), page('../x'), page('home'), {}, null]);

        expect(errors).toHaveLength(4);
        expect(errors[0]).toBe('Page 2 has an id that is not accepted. A page id must be 1 to 64 letters, digits, hyphens or underscores, starting with a letter or digit.');
        expect(errors[1]).toBe('The page id "home" is used more than once. Each page id must be unique.');
        expect(errors[2]).toContain('Page 4 has an id that is not accepted.');
        expect(errors[3]).toContain('Page 5 has an id that is not accepted.');
        expect(errors.join(' ')).not.toContain('../x');
    });

    test('snapshot file names must be an accepted page id followed by .png or .txt', () => {
        expect(isSafeSnapshotName('home.png')).toBe(true);
        expect(isSafeSnapshotName('about-us.txt')).toBe(true);

        for (const name of ['home.json', '../home.png', 'a/home.png', '.png', 'home.png.png', 'home', `${'a'.repeat(65)}.png`, 1]) {
            expect(isSafeSnapshotName(name), String(name)).toBe(false);
        }
    });
});

test.describe('the manifest the site publishes', () => {
    async function report(pages: unknown[]) {
        const { server, origin } = await serve((_request, response) => {
            response.setHeader('Content-Type', 'application/json');
            response.end(JSON.stringify({ verification: { schema_version: 1, supported: true, enabled: true, valid: true, errors: [], pages } }));
        });
        try {
            return await fetchReport(origin, 'site-token');
        } finally {
            server.close();
        }
    }

    test('is accepted when every page id is accepted and unique', async () => {
        expect(isAbort(await report([page('home'), page('about')]))).toBe(false);
    });

    test('is refused as invalid when a page id is not accepted', async () => {
        const result = await report([page('home'), page('../../etc')]);

        expect(isAbort(result)).toBe(true);
        expect(isAbort(result) && result.reason).toBe('invalid_manifest');
        expect(isAbort(result) && result.detail[0]).toContain('Page 2 has an id that is not accepted.');
    });

    test('is refused as invalid when two pages share an id', async () => {
        const result = await report([page('home'), page('home')]);

        expect(isAbort(result) && result.reason).toBe('invalid_manifest');
        expect(isAbort(result) && result.detail).toEqual(['The page id "home" is used more than once. Each page id must be unique.']);
    });
});

test.describe('a baseline restored from the dashboard', () => {
    const png = Buffer.from('png');
    const checksum = createHash('sha256').update(png).digest('hex');

    async function pull(manifestPages: unknown[], names: string[]) {
        const { server, origin } = await serve((request, response) => {
            if (request.url?.startsWith('/files/')) {
                response.end(png);
                return;
            }
            response.setHeader('Content-Type', 'application/json');
            response.end(JSON.stringify({
                manifest: { pages: manifestPages },
                record: { run_id: 'r' },
                files: names.map((name) => ({ name, checksum, url: `${origin}/files/${encodeURIComponent(name)}` })),
            }));
        });
        const bundleDir = mkdtempSync(join(tmpdir(), 'phv-pull-'));
        try {
            return { result: await pullBaseline(origin, 'token', 'r', bundleDir, false), paths: bundlePaths(bundleDir) };
        } finally {
            server.close();
        }
    }

    test('is restored when its page ids and file names are accepted', async () => {
        const { result, paths } = await pull([page('home')], ['home.png', 'home.txt']);

        expect(result).toEqual({ ok: true, detail: '2 snapshot(s) restored' });
        expect(readdirSync(paths.snapshots).sort()).toEqual(['home.png', 'home.txt']);
    });

    test('is refused, writing nothing, when a file name is not accepted', async () => {
        const { result, paths } = await pull([page('home')], ['home.png', '../capture.json']);

        expect(result.ok).toBe(false);
        expect(result.detail).toBe('file 2 of the stored baseline is not named as a page id followed by .png or .txt');
        expect(existsSync(paths.snapshots)).toBe(false);
        expect(existsSync(paths.capture)).toBe(false);
    });

    test('is refused, writing nothing, when a page id in its manifest is not accepted', async () => {
        const { result, paths } = await pull([page('home'), page('a/b')], ['home.png']);

        expect(result.ok).toBe(false);
        expect(result.detail).toContain('Page 2 has an id that is not accepted.');
        expect(existsSync(paths.manifest)).toBe(false);
        expect(existsSync(paths.capture)).toBe(false);
    });
});

test('screenshots found on disk are sent only when named for an accepted page id', () => {
    const dir = mkdtempSync(join(tmpdir(), 'phv-artifacts-'));
    mkdirSync(join(dir, 'nested'));
    writeFileSync(join(dir, 'nested', 'home-actual.png'), '');
    writeFileSync(join(dir, 'nested', 'about-us-diff.png'), '');
    writeFileSync(join(dir, 'nested', 'bad name-expected.png'), '');
    writeFileSync(join(dir, 'nested', '-actual.png'), '');

    expect(findArtifacts(dir).map((artifact) => `${artifact.page}:${artifact.variant}`).sort()).toEqual(['about-us:diff', 'home:actual']);
});
