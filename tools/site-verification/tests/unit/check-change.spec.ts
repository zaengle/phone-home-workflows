import { expect, test } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * ci/check-change.php, which the `push` job runs on the files the `prepare` job hands over before
 * anything is committed. Each case builds a site repository with a base commit, writes the
 * handed-over files over it as the `Apply the changed files` step does, and runs the script there.
 */
const script = new URL('../../ci/check-change.php', import.meta.url).pathname;

/** The content-hash the script computes for a composer.json. */
function contentHash(composerJson: string): string {
    const run = spawnSync('php', [script, '--content-hash'], { input: composerJson, encoding: 'utf8' });
    expect(run.status, run.stderr).toBe(0);

    return run.stdout.trim();
}

type Json = Record<string, any>;

const BASE_JSON: Json = {
    name: 'zaengle/site',
    require: { 'craftcms/cms': '5.8.14', 'verbb/formie': '^3.1', php: '>=8.2' },
    'require-dev': { 'yiisoft/yii2-shell': '^2.0.3' },
    config: { 'allow-plugins': { 'craftcms/plugin-installer': true }, platform: { php: '8.2' } },
    scripts: { 'post-update-cmd': '@php craft up' },
};

function entry(name: string, version: string, reference: string, host = 'github.com'): Json {
    const repo = name;

    return {
        name,
        version,
        source: { type: 'git', url: `https://${host}/${repo}.git`, reference },
        dist: { type: 'zip', url: `https://api.${host}/repos/${repo}/zipball/${reference}`, reference, shasum: '' },
        type: 'library',
    };
}

const BASE_PACKAGES = [entry('craftcms/cms', '5.8.14', 'a'.repeat(40)), entry('verbb/formie', '3.1.43', 'b'.repeat(40))];
const BASE_DEV = [entry('yiisoft/yii2-shell', '2.0.5', 'c'.repeat(40))];

const PROJECT_YAML = `dateModified: 1700000000
plugins:
  formie:
    edition: standard
    enabled: true
    schemaVersion: 3.4.12
    settings:
      schemaVersion: 1.0.0
system:
  edition: pro
  name: 'Site'
  schemaVersion: 5.0.0.20
`;

function lock(composerJson: Json, packages: Json[], dev: Json[] = BASE_DEV, hash?: string): string {
    return `${JSON.stringify({
        _readme: ['This file locks the dependencies of your project to a known state'],
        'content-hash': hash ?? contentHash(JSON.stringify(composerJson)),
        packages,
        'packages-dev': dev,
        aliases: [],
        'minimum-stability': 'stable',
        'plugin-api-version': '2.6.0',
    }, null, 4)}\n`;
}

/** The handed-over files of an ordinary bump of craftcms/cms to 5.8.15. */
function bump(): Record<string, string> {
    const json = { ...BASE_JSON, require: { ...BASE_JSON.require, 'craftcms/cms': '5.8.15' } };

    return {
        'composer.json': `${JSON.stringify(json, null, 4)}\n`,
        'composer.lock': lock(json, [entry('craftcms/cms', '5.8.15', 'd'.repeat(40)), BASE_PACKAGES[1]]),
    };
}

/**
 * Runs the script in a site repository whose base commit holds BASE_JSON, its lock and
 * config/project/project.yaml, after writing `files` over it. `config` is PROJECT_CONFIG_FILES.
 */
function check(files: Record<string, string>, options: { config?: string; env?: Record<string, string>; directory?: string; basePackages?: Json[] } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'phv-content-'));
    const site = join(root, options.directory ?? '');
    const write = (file: string, text: string) => {
        mkdirSync(dirname(join(site, file)), { recursive: true });
        writeFileSync(join(site, file), text);
    };
    const git = (...args: string[]) => {
        const run = spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd: root, encoding: 'utf8' });
        if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);
    };

    git('init', '-q');
    write('composer.json', `${JSON.stringify(BASE_JSON, null, 4)}\n`);
    write('composer.lock', lock(BASE_JSON, options.basePackages ?? BASE_PACKAGES));
    write('config/project/project.yaml', PROJECT_YAML);
    git('add', '-A');
    git('commit', '-q', '-m', 'Base');

    for (const [file, text] of Object.entries(files)) {
        write(file, text);
    }

    const outputs = join(root, 'outputs');
    writeFileSync(outputs, '');
    const run = spawnSync('php', [script], {
        cwd: site,
        env: {
            PATH: process.env.PATH ?? '',
            PACKAGE: 'craftcms/cms',
            VERSION: '5.8.15',
            PROJECT_CONFIG_FILES: options.config ?? '',
            GITHUB_OUTPUT: outputs,
            ...options.env,
        },
        encoding: 'utf8',
    });
    const written = readFileSync(outputs, 'utf8');
    const moved = written.match(/^moved<<(\S+)\n([\s\S]*?)\n?\1\n/m)?.[2] ?? null;

    return { status: run.status, stdout: run.stdout, stderr: run.stderr, outputs: written, moved, errors: run.stdout.split('\n').filter((line) => line.startsWith('::error::')) };
}

test.describe('check-change.php', () => {
    test('computes the content-hash exactly as Composer does', () => {
        // Each expected hash was computed by Composer 2.11.2's own Locker::getContentHash. The
        // documents cover what a faithful copy has to get right: slashes and non-ASCII text escaped
        // as PHP escapes them, an empty object, config.platform and config.policy, and keys that
        // must be sorted.
        const plain = `{
    "name": "zaengle/site",
    "require": { "craftcms/cms": "5.8.14", "verbb/formie": "^3.1", "php": ">=8.2" },
    "require-dev": { "yiisoft/yii2-shell": "^2.0.3" },
    "repositories": [ { "type": "composer", "url": "https://composer.example.com/packages/" } ],
    "extra": {},
    "minimum-stability": "dev",
    "prefer-stable": true,
    "config": {
        "allow-plugins": { "craftcms/plugin-installer": true, "yiisoft/yii2-composer": true },
        "platform": { "php": "8.2" },
        "sort-packages": true
    },
    "autoload": { "psr-4": { "modules\\\\": "modules/" } },
    "description": "Café — ünïcode"
}`;
        const policy = plain
            .replace('"extra": {}', '"extra": { "craft": { "handle": "é/x" } }')
            .replace('"sort-packages": true', '"sort-packages": true,\n        "policy": { "block-insecure": false }');

        expect(contentHash(plain)).toBe('486a165a33a71b8da045d857c7fcbfb4');
        expect(contentHash(policy)).toBe('71ef461723d6310ab91b69ad6b96c037');
    });

    test('an ordinary bump passes and reports what moved', () => {
        const result = check(bump());

        expect(result.status, result.stdout).toBe(0);
        expect(result.errors).toEqual([]);
        expect(result.outputs).toContain('count=1\n');
        expect(result.moved).toBe('craftcms/cms 5.8.14 -> 5.8.15');
    });

    test('a bump that leaves composer.json untouched passes, as composer update package:version does', () => {
        const result = check({ 'composer.lock': lock(BASE_JSON, [entry('craftcms/cms', '5.8.15', 'd'.repeat(40)), BASE_PACKAGES[1]]) });

        expect(result.status, result.stdout).toBe(0);
    });

    test('the same holds inside a working directory', () => {
        const result = check(bump(), { directory: 'src' });

        expect(result.status, result.stdout).toBe(0);
        expect(result.moved).toBe('craftcms/cms 5.8.14 -> 5.8.15');
    });

    test('a change to composer.json scripts stops the run', () => {
        const files = bump();
        const json = JSON.parse(files['composer.json']);
        json.scripts['post-update-cmd'] = '@php craft up && echo changed';
        files['composer.json'] = JSON.stringify(json);
        files['composer.lock'] = lock(json, [entry('craftcms/cms', '5.8.15', 'd'.repeat(40)), BASE_PACKAGES[1]]);

        const result = check(files);

        expect(result.status).toBe(1);
        expect(result.errors).toEqual(['::error::Content check failed (composer.json): "scripts" differs from the base branch. Only the constraint for craftcms/cms may change.']);
        expect(result.outputs).toBe('');
    });

    test('a change to another requirement stops the run, and so does any other key', () => {
        for (const [change, named] of [
            [(json: Json) => { json.require['verbb/formie'] = '^3.2'; }, '"require" for verbb/formie'],
            [(json: Json) => { json.require['evil/plugin'] = '*'; }, '"require" for evil/plugin'],
            [(json: Json) => { delete json.require.php; }, '"require" for php'],
            [(json: Json) => { json['require-dev']['craftcms/cms'] = '*'; }, '"require-dev" for craftcms/cms'],
            [(json: Json) => { json.config['allow-plugins']['evil/plugin'] = true; }, '"config"'],
            [(json: Json) => { json.repositories = [{ type: 'vcs', url: 'https://example.com/x.git' }]; }, '"repositories"'],
            [(json: Json) => { json.autoload = { files: ['x.php'] }; }, '"autoload"'],
        ] as const) {
            const files = bump();
            const json = JSON.parse(files['composer.json']);
            change(json);
            files['composer.json'] = JSON.stringify(json);
            files['composer.lock'] = lock(json, [entry('craftcms/cms', '5.8.15', 'd'.repeat(40)), BASE_PACKAGES[1]]);

            const result = check(files);

            expect(result.status, named).toBe(1);
            expect(result.errors.join('\n'), named).toContain(`(composer.json): ${named} differs`);
        }
    });

    test('a changed package downloading from a host that is not allowed stops the run', () => {
        const files = bump();
        const json = JSON.parse(files['composer.json']);
        files['composer.lock'] = lock(json, [entry('craftcms/cms', '5.8.15', 'd'.repeat(40), 'example.com'), BASE_PACKAGES[1]]);

        const result = check(files);

        expect(result.status).toBe(1);
        expect(result.errors).toContain('::error::Content check failed (composer.lock, craftcms/cms): its dist URL is on api.example.com, which is not an allowed package host.');
        expect(result.errors).toContain('::error::Content check failed (composer.lock, craftcms/cms): its source URL is on example.com, which is not an allowed package host.');
    });

    test('an added package is held to the same hosts, and a host the caller adds is allowed', () => {
        const files = bump();
        const json = JSON.parse(files['composer.json']);
        files['composer.lock'] = lock(json, [entry('craftcms/cms', '5.8.15', 'd'.repeat(40)), BASE_PACKAGES[1], entry('vendor/private', '1.0.0', 'e'.repeat(40), 'satis.example.com')]);

        expect(check(files).errors.join('\n')).toContain('(composer.lock, vendor/private): its dist URL is on api.satis.example.com');

        const extended = check(files, { env: { PACKAGE_HOSTS: 'api.github.com github.com satis.example.com api.satis.example.com' } });
        expect(extended.status, extended.stdout).toBe(0);
        expect(extended.moved).toBe('craftcms/cms 5.8.14 -> 5.8.15\nvendor/private new -> 1.0.0');
    });

    test('a URL that is not https stops the run, whatever the host, and cannot write a command of its own', () => {
        const files = bump();
        const json = JSON.parse(files['composer.json']);
        const target = entry('craftcms/cms', '5.8.15', 'd'.repeat(40));
        target.dist.url = 'http://api.github.com/repos/craftcms/cms/zipball/d';
        target.source.url = 'https://github.com/craftcms/cms.git\n::warning::injected';
        files['composer.lock'] = lock(json, [target, BASE_PACKAGES[1]]);

        const result = check(files, { env: { PACKAGE_HOSTS: 'api.github.com github.com' } });

        expect(result.status).toBe(1);
        expect(result.errors).toContain('::error::Content check failed (composer.lock, craftcms/cms): its dist URL is not an https URL: http://api.github.com/repos/craftcms/cms/zipball/d');
        expect(result.stdout.split('\n').some((line) => line.startsWith('::warning::'))).toBe(false);
        for (const [kind, url] of [['dist', 'file:///tmp/x.zip'], ['dist', '/tmp/x'], ['dist', 'https://github.com@example.com/x'], ['source', 'git@github.com:x/y.git'], ['dist', 'https://github.com:8443/x']]) {
            const other = entry('craftcms/cms', '5.8.15', 'd'.repeat(40));
            other[kind].url = url;
            const run = check({ ...files, 'composer.lock': lock(json, [other, BASE_PACKAGES[1]]) });
            expect(run.status, url).toBe(1);
            expect(run.errors.join('\n'), url).toContain(`its ${kind} URL is not an https URL`);
        }
    });

    test('packages that did not change are not held to the hosts', () => {
        // A site whose lock already holds a package from elsewhere can still be remediated.
        const files = bump();
        const json = JSON.parse(files['composer.json']);
        const local = { name: 'modules/local', version: 'dev-main', dist: { type: 'path', url: 'modules/local', reference: 'x' }, type: 'library' };
        const packages = [entry('craftcms/cms', '5.8.15', 'd'.repeat(40)), BASE_PACKAGES[1], local];

        const kept = check({ ...files, 'composer.lock': lock(json, packages) }, { basePackages: [...BASE_PACKAGES, local] });
        expect(kept.status, kept.stdout).toBe(0);

        // Added, so it is held to them.
        const added = check({ ...files, 'composer.lock': lock(json, packages) });
        expect(added.status).toBe(1);
        expect(added.errors.join('\n')).toContain('(composer.lock, modules/local): its dist URL is not an https URL');
    });

    test('a target that ends at another version stops the run', () => {
        const files = bump();
        const json = JSON.parse(files['composer.json']);
        files['composer.lock'] = lock(json, [entry('craftcms/cms', '5.8.16', 'd'.repeat(40)), BASE_PACKAGES[1]]);

        const result = check(files);

        expect(result.status).toBe(1);
        expect(result.errors).toEqual(['::error::Content check failed (composer.lock, craftcms/cms): the package is at 5.8.16, not 5.8.15.']);

        // A leading v on either side is the same version, as the comparison treats it.
        files['composer.lock'] = lock(json, [entry('craftcms/cms', 'v5.8.15', 'd'.repeat(40)), BASE_PACKAGES[1]]);
        expect(check(files).status).toBe(0);

        files['composer.lock'] = lock(json, [BASE_PACKAGES[1]]);
        expect(check(files).errors).toContain('::error::Content check failed (composer.lock, craftcms/cms): the package is not in the lock file.');
    });

    test('a content-hash that is not the one for the new composer.json stops the run', () => {
        const files = bump();
        const json = JSON.parse(files['composer.json']);
        files['composer.lock'] = lock(json, [entry('craftcms/cms', '5.8.15', 'd'.repeat(40)), BASE_PACKAGES[1]], BASE_DEV, contentHash(JSON.stringify(BASE_JSON)));

        const result = check(files);

        expect(result.status).toBe(1);
        expect(result.errors).toEqual(['::error::Content check failed (composer.lock): its content-hash is not the one Composer computes for the new composer.json.']);
    });

    test('a package listed twice stops the run', () => {
        const files = bump();
        const json = JSON.parse(files['composer.json']);
        files['composer.lock'] = lock(json, [entry('craftcms/cms', '5.8.15', 'd'.repeat(40)), BASE_PACKAGES[1], BASE_PACKAGES[1]]);

        expect(check(files).errors).toContain('::error::Content check failed (composer.lock, verbb/formie): the package is listed more than once.');
    });

    test('project config that changes only schemaVersion lines passes', () => {
        const yaml = PROJECT_YAML.replace('    schemaVersion: 3.4.12', '    schemaVersion: 3.4.13').replace("  schemaVersion: 5.0.0.20", '  schemaVersion: 5.0.0.21');
        const result = check({ ...bump(), 'config/project/project.yaml': yaml }, { config: 'config/project/project.yaml' });

        expect(result.status, result.stdout).toBe(0);
    });

    test('any other change to project config stops the run', () => {
        for (const [yaml, why] of [
            [PROJECT_YAML.replace('enabled: true', 'enabled: false'), 'line 5 changed, and only schemaVersion lines may change.'],
            [PROJECT_YAML.replace('dateModified: 1700000000', 'dateModified: 1700000001'), 'line 1 changed, and only schemaVersion lines may change.'],
            [PROJECT_YAML.replace('      schemaVersion: 1.0.0', '      schemaVersion: 1.0.1'), 'line 8 sets a schemaVersion outside system or plugins.<handle>.'],
            [PROJECT_YAML.replace('    schemaVersion: 3.4.12', '    schemaVersion: 3.4.13 # x'), 'line 6 changed, and only schemaVersion lines may change.'],
            [PROJECT_YAML.replace('    schemaVersion: 3.4.12', '    schemaVersion: "3.4.13"'), 'line 6 changed, and only schemaVersion lines may change.'],
            [`${PROJECT_YAML}extra: 1\n`, 'lines were added or removed. Only schemaVersion lines may change.'],
        ] as const) {
            const result = check({ ...bump(), 'config/project/project.yaml': yaml }, { config: 'config/project/project.yaml' });

            expect(result.status, why).toBe(1);
            expect(result.errors, why).toEqual([`::error::Content check failed (config/project/project.yaml): ${why}`]);
        }
    });

    test('a project config file the base branch does not have stops the run', () => {
        const result = check({ ...bump(), 'config/project/fields/new.yaml': 'name: New\n' }, { config: 'config/project/project.yaml config/project/fields/new.yaml' });

        expect(result.status).toBe(1);
        expect(result.errors).toEqual(['::error::Content check failed (config/project/fields/new.yaml): the file is not on the base branch, and only existing project config files may change.']);
    });

    test('what moved is recomputed from both lock files, dev packages, additions and removals included', () => {
        const json = { ...BASE_JSON, require: { ...BASE_JSON.require, 'craftcms/cms': '5.8.15' } };
        const dev = [{ ...BASE_DEV[0], version: '2.0.6' }];
        const bumped = { ...entry('craftcms/cms', '5.8.15', 'd'.repeat(40)) };
        const added = entry('verbb/base', '3.0.17', 'f'.repeat(40));
        const result = check({ 'composer.json': JSON.stringify(json), 'composer.lock': lock(json, [bumped, added], dev) });

        expect(result.status, result.stdout).toBe(0);
        expect(result.moved).toBe([
            'craftcms/cms 5.8.14 -> 5.8.15',
            'verbb/base new -> 3.0.17',
            'yiisoft/yii2-shell 2.0.5 -> 2.0.6',
            'verbb/formie 3.1.43 -> removed',
        ].join('\n'));
        expect(result.outputs).toContain('count=4\n');
    });

    test('what moved cannot close the block it is shown in or carry markup', () => {
        const json = { ...BASE_JSON, require: { ...BASE_JSON.require, 'craftcms/cms': '5.8.15' } };
        const odd = { ...entry('verbb/formie', '3.1.43', 'b'.repeat(40)), version: '3.1.44```\n<img src=x>' };
        const result = check({ 'composer.json': JSON.stringify(json), 'composer.lock': lock(json, [entry('craftcms/cms', '5.8.15', 'd'.repeat(40)), odd]) });

        expect(result.status, result.stdout).toBe(0);
        expect(result.moved).toBe('craftcms/cms 5.8.14 -> 5.8.15\nverbb/formie 3.1.43 -> 3.1.44?????img?src?x?');
    });

    test('a package host that is not a host name is refused', () => {
        const result = check(bump(), { env: { PACKAGE_HOSTS: 'github.com *.example.com' } });

        expect(result.status).toBe(1);
        expect(result.errors).toEqual(['::error::The package host "*.example.com" is not a host name.']);
    });
});
