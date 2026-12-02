import { expect, test } from '@playwright/test';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { promisify } from 'node:util';

/**
 * The two scripts the workflows run to say what happened. They compose the sentences a reviewer
 * reads in a pull request and the outputs a calling workflow branches on, so each state they
 * distinguish is pinned here rather than discovered on a real run.
 */
const ci = new URL('../../ci', import.meta.url).pathname;

test('the CI linter receives the whole ignore pattern as one argument', () => {
    const dir = mkdtempSync(join(tmpdir(), 'phv-actionlint-'));
    const calls = join(dir, 'calls');
    writeFileSync(join(dir, 'docker'), `#!/usr/bin/env node
require('fs').writeFileSync(process.env.CALLS, JSON.stringify(process.argv.slice(2)));
`, { mode: 0o755 });
    const workflow = readFileSync(new URL('../../../../.github/workflows/tests.yml', import.meta.url), 'utf8');
    const step = workflow.split('      - name: Lint the workflows\n')[1].split('      - name: Set up Node\n')[0];
    expect(step).toContain('        run: |\n');
    const script = step.split('        run: |\n')[1].split('\n').map((line) => line.replace(/^ {10}/, '')).join('\n');
    const run = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
        cwd: dir,
        env: { PATH: `${dir}:${process.env.PATH ?? ''}`, CALLS: calls },
        encoding: 'utf8',
    });

    expect(run.status, run.stderr).toBe(0);
    const args = JSON.parse(readFileSync(calls, 'utf8')) as string[];
    expect(args.slice(args.indexOf('-ignore'))).toEqual(['-ignore', 'property "workflow_sha" is not defined in object type']);
});

test('the workflow treats shell syntax in remediation inputs as a literal commit message', () => {
    const dir = mkdtempSync(join(tmpdir(), 'phv-input-'));
    const marker = join(dir, 'executed');
    const seen = join(dir, 'seen');
    writeFileSync(join(dir, 'git'), `#!/usr/bin/env node
const args = process.argv.slice(2).join(' ');
if (args === 'rev-parse --show-prefix') process.stdout.write('src/\\n');
else if (args === 'rev-parse --show-toplevel') process.stdout.write(process.env.TOP + '\\n');
else if (args === 'rev-parse HEAD') process.stdout.write('a'.repeat(40) + '\\n');
else process.exit(1);
`, { mode: 0o755 });
    const script = join(dir, '.phonehome-runner/tools/site-verification/ci');
    mkdirSync(script, { recursive: true });
    writeFileSync(join(script, 'commit-change.sh'), `#!/usr/bin/env node
require('fs').writeFileSync(process.env.SEEN, JSON.stringify({ message: process.env.MESSAGE, files: process.env.FILES, base: process.env.BASE_SHA, cwd: process.cwd() }));
`, { mode: 0o755 });
    const workflow = readFileSync(new URL('../../../../.github/workflows/remediate.yml', import.meta.url), 'utf8');
    const step = workflow.split('      - name: Push the branch\n')[1].split('\n  # Waits for the baseline')[0];
    const body = step.split('        run: |\n')[1].split('\n').map((line) => line.replace(/^ {10}/, '')).join('\n');
    const version = `5.8.15 $(touch "${marker}")`;
    const run = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', body], {
        cwd: dir,
        env: {
            PATH: `${dir}:${process.env.PATH ?? ''}`, SEEN: seen, TOP: dir, GITHUB_WORKSPACE: dir,
            BRANCH: 'security/patch-1', PACKAGE: 'craftcms/cms', VERSION: version, PATCH_ID: '1',
            PROJECT_CONFIG_FILES: 'config/project/project.yaml',
        },
        encoding: 'utf8',
    });

    expect(run.status, run.stderr).toBe(0);
    expect(existsSync(marker)).toBe(false);
    const commit = JSON.parse(readFileSync(seen, 'utf8')) as Record<string, string>;
    expect(commit.message).toBe(`Security: craftcms/cms to ${version} (Phone Home patch 1)`);
    expect(commit.files.split('\n')).toEqual(['src/composer.lock', 'src/composer.json', 'src/config/project/project.yaml']);
    expect(commit.base).toBe('a'.repeat(40));
    expect(realpathSync(commit.cwd)).toBe(realpathSync(dir));
});

interface GitHubCall { method: string; url: string; body: unknown }

/**
 * Runs ci/commit-change.sh against a stand-in for GitHub's REST and GraphQL APIs, recording each
 * request. `answer` decides each response.
 */
async function commitChange(
    files: Record<string, string | null>,
    answer: (call: GitHubCall) => { status: number; body: unknown },
): Promise<{ status: number | null; stderr: string; outputs: string; calls: GitHubCall[] }> {
    const dir = mkdtempSync(join(tmpdir(), 'phv-commit-'));
    const paths: string[] = [];
    for (const [path, content] of Object.entries(files)) {
        paths.push(path);
        if (content !== null) {
            mkdirSync(join(dir, path, '..'), { recursive: true });
            writeFileSync(join(dir, path), content);
        }
    }
    const calls: GitHubCall[] = [];
    const server = createServer((request, response) => {
        let raw = '';
        request.on('data', (chunk) => { raw += chunk; });
        request.on('end', () => {
            const call = { method: request.method ?? '', url: request.url ?? '', body: raw === '' ? null : JSON.parse(raw) };
            calls.push(call);
            const { status, body } = answer(call);
            response.writeHead(status, { 'Content-Type': 'application/json' });
            response.end(JSON.stringify(body));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const outputs = join(dir, 'outputs');
    writeFileSync(outputs, '');
    try {
        const result = await new Promise<{ status: number | null; stderr: string }>((resolve) => {
            execFile('bash', [join(ci, 'commit-change.sh')], {
                cwd: dir,
                env: {
                    PATH: process.env.PATH ?? '',
                    BRANCH: 'security/patch-7-site-3',
                    BASE_SHA: 'b'.repeat(40),
                    MESSAGE: 'Security: craftcms/cms to 5.8.15 (Phone Home patch 7)',
                    FILES: paths.join('\n'),
                    GH_TOKEN: 'job-token',
                    GITHUB_REPOSITORY: 'zaengle/site',
                    GITHUB_API_URL: `http://127.0.0.1:${port}`,
                    GITHUB_GRAPHQL_URL: `http://127.0.0.1:${port}/graphql`,
                    GITHUB_OUTPUT: outputs,
                },
            }, (error, _stdout, stderr) => resolve({ status: error ? (error as { code?: number }).code ?? 1 : 0, stderr }));
        });

        return { ...result, outputs: readFileSync(outputs, 'utf8'), calls };
    } finally {
        server.close();
    }
}

const COMMITTED = 'c'.repeat(40);

function github(call: GitHubCall): { status: number; body: unknown } {
    if (call.method === 'POST' && call.url === '/repos/zaengle/site/git/refs') {
        return { status: 201, body: { ref: 'refs/heads/security/patch-7-site-3' } };
    }
    if (call.method === 'POST' && call.url === '/graphql') {
        return { status: 200, body: { data: { createCommitOnBranch: { commit: { oid: COMMITTED } } } } };
    }

    return { status: 204, body: {} };
}

test('the remediation commit is made through the API, on a branch created at the base', async () => {
    const { status, stderr, outputs, calls } = await commitChange({
        'src/composer.lock': '{"packages":[]}\n',
        'src/composer.json': '{"require":{}}\n',
    }, github);

    expect(status, stderr).toBe(0);
    expect(outputs).toBe(`head_sha=${COMMITTED}\n`);
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual(['POST /repos/zaengle/site/git/refs', 'POST /graphql']);
    expect(calls[0].body).toEqual({ ref: 'refs/heads/security/patch-7-site-3', sha: 'b'.repeat(40) });
    const input = (calls[1].body as { variables: { input: Record<string, unknown> } }).variables.input;
    expect(input.branch).toEqual({ repositoryNameWithOwner: 'zaengle/site', branchName: 'security/patch-7-site-3' });
    expect(input.expectedHeadOid).toBe('b'.repeat(40));
    expect(input.message).toEqual({ headline: 'Security: craftcms/cms to 5.8.15 (Phone Home patch 7)' });
    expect(input.fileChanges).toEqual({
        additions: [
            { path: 'src/composer.lock', contents: Buffer.from('{"packages":[]}\n').toString('base64') },
            { path: 'src/composer.json', contents: Buffer.from('{"require":{}}\n').toString('base64') },
        ],
        deletions: [],
    });
});

test('a remediation commit GitHub refuses deletes the branch it created', async () => {
    const { status, stderr, outputs, calls } = await commitChange({ 'composer.lock': '{}\n' }, (call) => (
        call.url === '/graphql'
            ? { status: 200, body: { errors: [{ message: 'Expected branch to point to something else' }] } }
            : github(call)
    ));

    expect(status).not.toBe(0);
    expect(stderr).toContain('GitHub refused the commit');
    expect(outputs).toBe('');
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
        'POST /repos/zaengle/site/git/refs',
        'POST /graphql',
        'DELETE /repos/zaengle/site/git/refs/heads/security/patch-7-site-3',
    ]);
});

test('a remediation branch that cannot be created is not committed to', async () => {
    const { status, stderr, calls } = await commitChange({ 'composer.lock': '{}\n' }, (call) => (
        call.url === '/repos/zaengle/site/git/refs' ? { status: 422, body: { message: 'Reference already exists' } } : github(call)
    ));

    expect(status).not.toBe(0);
    expect(stderr).toContain('HTTP 422');
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual(['POST /repos/zaengle/site/git/refs']);
});

test('a remediation commit refuses a path outside the repository', async () => {
    const { status, stderr, calls } = await commitChange({ '../escape.lock': null }, github);

    expect(status).not.toBe(0);
    expect(stderr).toContain('is not a path inside the repository');
    expect(calls).toEqual([]);
});

function prBody(env: Record<string, string>): string {
    const run = spawnSync('bash', [join(ci, 'pr-body.sh')], {
        env: { PATH: process.env.PATH ?? '', ...env },
        encoding: 'utf8',
    });

    expect(run.status, run.stderr).toBe(0);

    return run.stdout;
}

const verified = {
    PATCH_ID: '7',
    ORIGIN: 'https://staging.example',
    MOVED: 'craftcms/cms 5.8.14 -> 5.8.15',
    COUNT: '1',
    BASELINE: 'passed',
    BASELINE_SUMMARY: '9 checks passed.',
    DEPLOYED: '1',
    DEPLOY_JOB: 'success',
    DEPLOY_RUN_URL: 'https://github.com/z/x/actions/runs/9',
    VERIFY_JOB: 'failure',
    VERIFICATION: 'changes_detected',
    VERIFICATION_SUMMARY: '1 of 9 checks did not pass: screenshot:home changes_detected.',
    ENVIRONMENT: 'Environment: craftcms/cms 5.8.14 → 5.8.15.',
};

test.describe('pr-body.sh', () => {
    test('quotes the verdict the runner reported, not the job status', () => {
        const body = prBody(verified);

        expect(body).toContain('**Verification** — `changes_detected` against https://staging.example. 1 of 9 checks did not pass');
        expect(body).toContain('The deploy workflow finished (https://github.com/z/x/actions/runs/9).');
        expect(body).not.toContain('Deployed to');
        expect(body).toContain('**Environment: craftcms/cms 5.8.14 → 5.8.15.**');
        expect(body).toContain('It did not exercise forms, the control panel, queue jobs, console commands');
        expect(body).not.toContain('[!WARNING]');
    });

    test('a baseline that did not pass means nothing was compared', () => {
        const body = prBody({ ...verified, BASELINE: 'failed', BASELINE_SUMMARY: '2 of 9 checks did not pass: assert:home failed.', VERIFY_JOB: 'skipped', VERIFICATION: '' });

        expect(body).toContain('`not run`. The baseline of https://staging.example could not be captured, so nothing was compared. 2 of 9 checks did not pass');
    });

    test('a comparison that never produced a result is not a pass', () => {
        const body = prBody({ ...verified, VERIFY_JOB: 'skipped', VERIFICATION: '', VERIFICATION_SUMMARY: '' });

        expect(body).toContain('`not run`. The baseline was captured but the comparison against https://staging.example never produced a result.');
    });

    test('an undeployed environment is stated as saying nothing about the change', () => {
        const body = prBody({ ...verified, DEPLOYED: '0', DEPLOY_JOB: 'success', DEPLOY_RUN_URL: '' });

        expect(body).toContain('https://staging.example was not deployed with this branch');
        expect(body).toContain('It says nothing about this change.');
    });

    test('a failed deploy is told apart from no deploy', () => {
        const body = prBody({ ...verified, DEPLOYED: '0', DEPLOY_JOB: 'failure' });

        expect(body).toContain('The deploy to https://staging.example failed (https://github.com/z/x/actions/runs/9), so nothing was compared.');
    });

    test('no environment at all is a different kind of pull request, not a failed verification', () => {
        const body = prBody({ ...verified, ORIGIN: '', BASELINE: '', BASELINE_SUMMARY: '', DEPLOYED: '', DEPLOY_JOB: 'skipped', DEPLOY_RUN_URL: '', VERIFY_JOB: 'skipped', VERIFICATION: '', VERIFICATION_SUMMARY: '', ENVIRONMENT: '' });

        expect(body).toContain('**Not verified.** This site has no environment to verify on');
        expect(body).toContain('Review it as you would any dependency update.');
        expect(body).not.toContain('could not be captured');
        expect(body).not.toContain('was not deployed with this branch');
        expect(body).not.toContain('screenshots');
        expect(body).not.toContain('[!WARNING]');
    });

    test('a large move is labelled a dependency bump', () => {
        const body = prBody({ ...verified, COUNT: '54' });

        expect(body).toContain('This moves 54 packages. That is a dependency bump');
    });

    test('the assessment behind the patch is quoted when Phone Home answered', () => {
        const context = JSON.stringify({
            patch: { title: 'Craft CMS 5.8.15 security release', url: 'https://ph.example/patches/7', severity: 'high', severity_rationale: 'Auth bypass.\nEvery site.', assessed_by: 'Ada' },
            reviews: [{ name: 'Grace' }],
            releases: [{ craft_handle: 'cms', version: '5.8.15', ghsa_id: 'GHSA-xxxx' }],
            dispatched_by: 'Jesse',
        });

        const body = prBody({ ...verified, CONTEXT: context });

        expect(body).toContain('**Why** — [Craft CMS 5.8.15 security release](https://ph.example/patches/7), severity high.');
        expect(body).toContain('Fixes cms 5.8.15 (GHSA-xxxx).');
        expect(body).toContain('> Auth bypass.\n> Every site.');
        expect(body).toContain('Assessed by Ada; signed off by Grace; dispatched by Jesse.');
    });

    test('an unreachable dashboard is said so rather than omitted', () => {
        const body = prBody({ ...verified, CONTEXT: '', DASHBOARD_ORIGIN: 'https://ph.example/' });

        expect(body).toContain('Phone Home could not be reached for the assessment behind [patch 7](https://ph.example/patches/7)');
    });

    test('the patch is a link to Phone Home, never a bare #number that GitHub links to an unrelated issue', () => {
        // On zaengle/v4.1.zaengle.com#291 "patch #90" linked to that repository's own #90.
        const context = JSON.stringify({ patch: { title: 'Formie 3.1.43', url: 'https://ph.example/patches/90' }, reviews: [] });
        const answered = prBody({ ...verified, PATCH_ID: '90', CONTEXT: context, DASHBOARD_ORIGIN: 'https://elsewhere.example' });
        const unreachable = prBody({ ...verified, PATCH_ID: '90', CONTEXT: '', DASHBOARD_ORIGIN: 'https://ph.example' });
        const nowhere = prBody({ ...verified, PATCH_ID: '90', CONTEXT: '' });

        // The page's own URL wins over one built from the origin.
        expect(answered).toContain('Prepared by Phone Home for [patch 90](https://ph.example/patches/90).');
        expect(unreachable).toContain('Prepared by Phone Home for [patch 90](https://ph.example/patches/90).');
        expect(nowhere).toContain('Prepared by Phone Home for patch 90.');

        for (const body of [answered, unreachable, nowhere]) {
            expect(body).not.toMatch(/(^|[^\w&/])#\d+/m);
        }
    });

    test('a command with quotes in what moved does not break the body', () => {
        const body = prBody({ ...verified, MOVED: 'vendor/pkg "^2" -> 2.0.0' });

        expect(body).toContain('vendor/pkg "^2" -> 2.0.0');
    });
});

test.describe('pr-body.sh on how the deploy was confirmed', () => {
    test('the deploy workflow finishing and the environment confirming it are stated as two facts', () => {
        const body = prBody({ ...verified, DEPLOY_CONFIRMED_BY: 'commit', DEPLOY_CONFIRMATION: 'the environment reported commit dca2ad2f0c6b' });

        expect(body).toContain(
            'The deploy workflow finished (https://github.com/z/x/actions/runs/9). Before the comparison, the environment reported commit dca2ad2f0c6b, confirming that https://staging.example was running this branch.',
        );
    });

    test('the lock file hash and the versions are named the same way', () => {
        expect(prBody({ ...verified, DEPLOY_CONFIRMED_BY: 'lock_hash', DEPLOY_CONFIRMATION: 'the environment reported lock file hash 3f2b' })).toContain(
            'Before the comparison, the environment reported lock file hash 3f2b, confirming',
        );
        expect(
            prBody({ ...verified, DEPLOY_CONFIRMED_BY: 'versions', DEPLOY_CONFIRMATION: 'the environment reported the Craft and plugin versions in the lock file' }),
        ).toContain('Before the comparison, the environment reported the Craft and plugin versions in the lock file, confirming');
    });

    test('a comparison whose wait was never confirmed says so, rather than implying it was', () => {
        // The case the review found: the deploy workflow finished, the wait timed out, and the old
        // wording read as though staging had confirmed the branch in some unrecorded way.
        const body = prBody({ ...verified, VERIFICATION: 'inconclusive', DEPLOY_CONFIRMED_BY: '', DEPLOY_CONFIRMATION: '' });

        expect(body).toContain(
            'https://staging.example did not confirm that it was running this branch before the comparison, so the result above may not be of this change.',
        );
        expect(body).not.toContain('confirming that');
    });
});

test.describe('pr-body.sh on how far the update reached', () => {
    test('an exact update says nothing else was allowed to move', () => {
        expect(prBody({ ...verified, SCOPE: 'exact' })).toContain('Only the requested package was allowed to move.');
    });

    test('a widened update says how far and quotes the conflict that made it widen', () => {
        const body = prBody({ ...verified, SCOPE: 'dependencies', SCOPE_REASON: 'verbb/formie 3.1.43 requires verbb/base ^3.0.17.' });

        expect(body).toContain('its own dependencies were allowed to move as well, with the fewest changes Composer could make. No root requirement, such as Craft, was moved. Composer reported: verbb/formie 3.1.43 requires verbb/base ^3.0.17.');
        expect(prBody({ ...verified, SCOPE: 'all', SCOPE_REASON: 'x' })).toContain('root requirements such as Craft were allowed to move too');
    });

    test('a run that did not resolve the change says nothing about scope', () => {
        expect(prBody({ ...verified, SCOPE: '' })).not.toContain('allowed to move');
    });
});

test.describe('pr-body.sh on the text the prepare job hands over', () => {
    const MARKUP = 'a `b` <c> [d](e) | @f !g #h *i* &amp; {j} \\k';

    test('single-line text keeps ordinary punctuation and reduces everything else to "?"', () => {
        const body = prBody({
            ...verified,
            SCOPE: 'dependencies',
            SCOPE_REASON: `verbb/formie 3.1.43 requires verbb/base ^3.0.17 (it said: "no"). ${MARKUP}\nnext line`,
            SCHEMA_ERROR: `Could not install. ${MARKUP}`,
            DEPLOY_CONFIRMATION: `the environment reported commit dca2ad2f ${MARKUP}`,
        });

        expect(body).toContain('Composer reported: verbb/formie 3.1.43 requires verbb/base ^3.0.17 (it said: "no"). a ?b? ?c? ?d?(e) ? ?f ?g ?h ?i? ?amp; ?j? ?k next line');
        expect(body).toContain('> Could not install. a ?b? ?c? ?d?(e) ? ?f ?g ?h ?i? ?amp; ?j? ?k Check that project config');
        expect(body).toContain('Before the comparison, the environment reported commit dca2ad2f a ?b? ?c? ?d?(e) ? ?f ?g ?h ?i? ?amp; ?j? ?k, confirming');
    });

    test('list text is reduced line by line, keeping the arrow between before and after', () => {
        const body = prBody({
            ...verified,
            SCHEMA_CHANGES: 'formie 3.4.12 -> 3.4.13\n\nseo <x> -> [y]\r',
            APPLY_LOCALLY: 'verbb/formie: m261001_000000_move_settings.php\nevil `x` @y',
            SCHEMA_UNKNOWN: 'seomatic\nretour <b>',
        });

        expect(body).toContain('- formie 3.4.12 -> 3.4.13\n- seo ?x? -> ?y?\n\n');
        expect(body).toContain('> - verbb/formie: m261001_000000_move_settings.php\n> - evil ?x? ?y\n');
        expect(body).toContain('> - seomatic\n> - retour ?b?\n');
    });

    test('long text is cut rather than carried whole', () => {
        const body = prBody({ ...verified, SCOPE: 'all', SCOPE_REASON: 'x'.repeat(1000), SCHEMA_UNKNOWN: 'y'.repeat(1000) });

        expect(body).toContain(`Composer reported: ${'x'.repeat(400)}\n`);
        expect(body).toContain(`> - ${'y'.repeat(200)}\n`);
    });

    test('a scope that is not one of the known values is refused', () => {
        const run = spawnSync('bash', [join(ci, 'pr-body.sh')], { env: { PATH: process.env.PATH ?? '', ...verified, SCOPE: 'exact`x`' }, encoding: 'utf8' });

        expect(run.status).toBe(1);
        expect(run.stdout).toBe('');
        expect(run.stderr).toContain('SCOPE must be exact, dependencies, all or empty.');
    });
});

test.describe('pr-body.sh on a resumed branch', () => {
    test('a branch an earlier run pushed points at its commit rather than showing an empty list', () => {
        const body = prBody({ ...verified, MOVED: '', COUNT: '' });

        expect(body).toContain("so what moved is in that branch's commit rather than repeated here.");
        expect(body).not.toContain('```\n\n```');
    });
});

/**
 * A stand-in `gh` for open-pr.sh, recording each call so a test can say which of create and edit
 * ran. `openUrl` is the pull request already open for the branch, or empty for none.
 */
function fakePrGh(openUrl: string): { dir: string; calls: string } {
    const dir = mkdtempSync(join(tmpdir(), 'phv-gh-'));
    const calls = join(dir, 'calls');

    writeFileSync(calls, '');
    writeFileSync(
        join(dir, 'gh'),
        `#!/usr/bin/env bash
echo "$*" >> '${calls}'
case "$1 $2" in
  "pr list") echo '${openUrl}' ;;
  "pr edit") [ "$4" = --body-file ] && cp "$5" '${join(dir, 'edited')}'; exit 0 ;;
  "pr view") printf '%s' "$PREVIOUS_BODY" ;;
  "pr create") echo "https://github.com/z/x/pull/26" ;;
  *) echo "unexpected gh $*" >&2; exit 64 ;;
esac`,
    );
    spawnSync('chmod', ['+x', join(dir, 'gh')]);

    return { dir, calls };
}

/**
 * Runs open-pr.sh with `body` as this run's body. `env` adds what the run detected, and
 * PREVIOUS_BODY, which is what `gh pr view` answers for the open pull request.
 */
function openPr(openUrl: string, body = 'This run.\n', env: Record<string, string> = {}) {
    const gh = fakePrGh(openUrl);
    const outputs = join(gh.dir, 'outputs');
    const bodyFile = join(gh.dir, 'pr-body.md');
    writeFileSync(outputs, '');
    writeFileSync(bodyFile, body);

    const run = spawnSync('bash', [join(ci, 'open-pr.sh')], {
        env: {
            PATH: `${gh.dir}:${process.env.PATH ?? ''}`,
            GITHUB_OUTPUT: outputs,
            BRANCH: 'security/patch-31-site-2',
            BASE: 'main',
            TITLE: 'Security: craftcms/cms to 5.8.15',
            BODY_FILE: bodyFile,
            ...env,
        },
        encoding: 'utf8',
    });
    const edited = join(gh.dir, 'edited');

    return {
        status: run.status,
        stderr: run.stderr,
        outputs: readFileSync(outputs, 'utf8'),
        calls: readFileSync(gh.calls, 'utf8').trim().split('\n').map((call) => call.replace(bodyFile, 'BODY')),
        edited: existsSync(edited) ? readFileSync(edited, 'utf8') : null,
    };
}

test.describe('open-pr.sh', () => {
    test('with no pull request open, a draft is created and its URL published', () => {
        const result = openPr('');

        expect(result.status, result.stderr).toBe(0);
        expect(result.calls).toEqual([
            'pr list --head security/patch-31-site-2 --state open --json url --jq .[0].url // empty',
            'pr create --draft --base main --head security/patch-31-site-2 --title Security: craftcms/cms to 5.8.15 --body-file BODY',
        ]);
        expect(result.outputs).toBe('url=https://github.com/z/x/pull/26\n');
    });

    test('a re-run updates the open pull request instead of asking for a second one', () => {
        // The pilot's re-run: #25 was already open for the branch, GitHub refused a second pull
        // request, the job failed, and #25 kept the first attempt's inconclusive verdict.
        const result = openPr('https://github.com/z/x/pull/25');

        expect(result.status, result.stderr).toBe(0);
        expect(result.calls).toEqual([
            'pr list --head security/patch-31-site-2 --state open --json url --jq .[0].url // empty',
            'pr view https://github.com/z/x/pull/25 --json body --jq .body',
            'pr edit https://github.com/z/x/pull/25 --body-file BODY',
        ]);
        expect(result.outputs).toBe('url=https://github.com/z/x/pull/25\n');
        expect(result.edited).toBe('This run.\n');
    });

    const CAUTION = '> [!CAUTION]\n> **Apply this update locally before merging.** A migration in it writes project config.\n> - verbb/formie: m261001_000000_move_settings.php';

    test('a re-run that skipped the migration check keeps the open pull request\'s warning at the top', () => {
        const result = openPr('https://github.com/z/x/pull/25', 'This run.\n', { PREVIOUS_BODY: `${CAUTION}\n\nThe first run.\n` });

        expect(result.status, result.stderr).toBe(0);
        expect(result.edited).toBe(`${CAUTION}\n\nThis run.\n`);
    });

    test('a run that moved packages did the migration check, so its body stands as written', () => {
        const result = openPr('https://github.com/z/x/pull/25', 'This run.\n', { MOVED: 'verbb/formie 3.1.43 -> 3.1.46', PREVIOUS_BODY: `${CAUTION}\n\nThe first run.\n` });

        expect(result.status, result.stderr).toBe(0);
        expect(result.calls.some((call) => call.startsWith('pr view'))).toBe(false);
        expect(result.edited).toBe('This run.\n');
    });
});

test.describe('site-token.sh', () => {
    const SITE = { id: 3, name: 'Staging', url: 'https://staging.example' };
    const run = (env: Record<string, string>) => spawnSync('bash', [join(ci, 'site-token.sh')], { env: { PATH: process.env.PATH ?? '', ...env }, encoding: 'utf8' });

    test('a token the repository already holds is used as-is', () => {
        const result = run({ PHV_TOKEN: 'secret-from-repo', PHV_DASHBOARD_ORIGIN: 'https://ph.example' });

        expect(result.status).toBe(0);
        expect(result.stdout).toBe('secret-from-repo');
    });

    test('with no token and no dashboard there is nowhere to obtain one from', () => {
        const result = run({});

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('no dashboard origin');
    });

    test('outside a job that can request an identity token, the missing permission is named', () => {
        const result = run({ PHV_DASHBOARD_ORIGIN: 'https://ph.example' });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain("id-token: write");
    });

    test('with --json, a token the repository holds is answered alone, with no Access pair to offer', () => {
        const result = spawnSync('bash', [join(ci, 'site-token.sh'), '--json'], { env: { PATH: process.env.PATH ?? '', PHV_TOKEN: 'secret-from-repo' }, encoding: 'utf8' });

        expect(result.status).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual({ token: 'secret-from-repo' });
    });

    /**
     * The exchange, against a stand-in for both GitHub's identity endpoint and Phone Home. The
     * Cloudflare Access pair rides along with the token in `--json` mode, and the plain mode still
     * prints the token alone, because remediate.yml reads it that way for the pull request callback.
     */
    for (const format of ['--json', 'token'] as const) {
        test(`the exchange ${format === '--json' ? 'answers the token with the Access pair the site holds' : 'still prints the token alone'}`, async () => {
            const server = createServer((request, response) => {
                if (request.url?.startsWith('/idtoken')) {
                    response.setHeader('Content-Type', 'application/json');
                    response.end(JSON.stringify({ value: 'signed-identity' }));
                    return;
                }
                if (request.url === '/api/site-tokens' && request.headers.authorization === 'Bearer signed-identity') {
                    response.setHeader('Content-Type', 'application/json');
                    response.end(JSON.stringify({
                        token: 'token-from-phone-home',
                        site: { id: 3, name: 'Staging', url: 'https://staging.example' },
                        cloudflare_access: { client_id: 'access-id.access', client_secret: 'access-secret' },
                    }));
                    return;
                }
                response.writeHead(404).end();
            });
            await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
            const address = server.address();
            if (address === null || typeof address === 'string') throw new Error('No server address');
            const origin = `http://127.0.0.1:${address.port}`;
            try {
                const result = await promisify(execFile)('bash', [join(ci, 'site-token.sh'), ...(format === '--json' ? ['--json'] : [])], {
                    env: {
                        PATH: process.env.PATH ?? '',
                        PHV_DASHBOARD_ORIGIN: origin,
                        PHV_ORIGIN: 'https://staging.example',
                        ACTIONS_ID_TOKEN_REQUEST_URL: `${origin}/idtoken?api-version=2`,
                        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token',
                    },
                    encoding: 'utf8',
                });

                if (format === '--json') {
                    expect(JSON.parse(result.stdout)).toMatchObject({
                        token: 'token-from-phone-home',
                        cloudflare_access: { client_id: 'access-id.access', client_secret: 'access-secret' },
                    });
                } else {
                    expect(result.stdout).toBe('token-from-phone-home');
                }
            } finally {
                await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
            }
        });
    }

    test('with --run-token and a token the repository holds, that token is printed with a warning that it will stop working', () => {
        const result = spawnSync('bash', [join(ci, 'site-token.sh'), '--run-token'], { env: { PATH: process.env.PATH ?? '', PHV_TOKEN: 'secret-from-repo' }, encoding: 'utf8' });

        expect(result.status).toBe(0);
        expect(result.stdout).toBe('secret-from-repo');
        expect(result.stderr).toMatch(/^::warning::/);
        expect(result.stderr).toContain('no run token');
        expect(result.stderr).toContain('will stop working once Phone Home requires run tokens');
        // The warning names no token, so it cannot leak the one it is about.
        expect(result.stderr).not.toContain('secret-from-repo');
    });

    test('with --json and a token the repository holds, the same warning is given, so a workflow surfaces it', () => {
        const result = spawnSync('bash', [join(ci, 'site-token.sh'), '--json'], { env: { PATH: process.env.PATH ?? '', PHV_TOKEN: 'secret-from-repo' }, encoding: 'utf8' });

        expect(result.status).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual({ token: 'secret-from-repo' });
        expect(result.stderr).toMatch(/^::warning::/);
        expect(result.stderr).toContain('will stop working once Phone Home requires run tokens');
    });

    test('the default output, the site token alone, gives no warning', () => {
        const result = run({ PHV_TOKEN: 'secret-from-repo' });

        expect(result.stdout).toBe('secret-from-repo');
        expect(result.stderr).toBe('');
    });

    test('an unknown option is refused rather than read as the default', () => {
        const result = spawnSync('bash', [join(ci, 'site-token.sh'), '--run'], { env: { PATH: process.env.PATH ?? '', PHV_TOKEN: 'secret-from-repo' }, encoding: 'utf8' });

        expect(result.status).toBe(1);
        expect(result.stdout).toBe('');
    });

    /**
     * The exchange against a Phone Home that answers with a run token, or, standing in for one that
     * predates run tokens, without one. Each run counts the exchanges, so a test can tell that one
     * call yields both tokens.
     */
    async function runTokenExchange(args: string[], answer: Record<string, unknown>) {
        let exchanges = 0;
        const server = createServer((request, response) => {
            if (request.url?.startsWith('/idtoken')) {
                response.setHeader('Content-Type', 'application/json');
                response.end(JSON.stringify({ value: 'signed-identity' }));
                return;
            }
            if (request.url === '/api/site-tokens' && request.headers.authorization === 'Bearer signed-identity') {
                exchanges++;
                response.setHeader('Content-Type', 'application/json');
                response.end(JSON.stringify(answer));
                return;
            }
            response.writeHead(404).end();
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        if (address === null || typeof address === 'string') throw new Error('No server address');
        const origin = `http://127.0.0.1:${address.port}`;
        try {
            const result = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
                execFile('bash', [join(ci, 'site-token.sh'), ...args], {
                    env: {
                        PATH: process.env.PATH ?? '',
                        PHV_DASHBOARD_ORIGIN: origin,
                        PHV_ORIGIN: 'https://staging.example',
                        ACTIONS_ID_TOKEN_REQUEST_URL: `${origin}/idtoken?api-version=2`,
                        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token',
                    },
                    encoding: 'utf8',
                }, (error, stdout, stderr) => resolve({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr }));
            });

            return { ...result, exchanges };
        } finally {
            await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        }
    }

    const ANSWER = {
        token: 'token-from-phone-home',
        run_token: 'run-token-from-phone-home',
        run_token_expires_at: '2026-12-01T12:00:00Z',
        site: SITE,
        cloudflare_access: null,
    };

    test('an answer that names no site is refused, because the runner holds the origin to it', async () => {
        for (const args of [[], ['--json'], ['--run-token']]) {
            for (const site of [undefined, null, {}, { url: '' }]) {
                const result = await runTokenExchange(args, { token: 'token-from-phone-home', run_token: 'run-token-from-phone-home', site });

                expect(result.status, `${args.join(' ')} ${JSON.stringify(site)}`).not.toBe(0);
                expect(result.stdout).toBe('');
                expect(result.stderr).toContain('without naming the site');
            }
        }
    });

    test('a dashboard origin that is not https is refused before any exchange or token is printed', async () => {
        for (const dashboard of ['http://ph.example', 'ftp://ph.example', 'not a url']) {
            for (const env of [{ PHV_TOKEN: 'secret-from-repo' }, {}]) {
                const result = run({ ...env, PHV_DASHBOARD_ORIGIN: dashboard });

                expect(result.status, dashboard).toBe(1);
                expect(result.stdout).toBe('');
                expect(result.stderr).toContain('is not an https URL');
            }
        }
        for (const dashboard of ['https://ph.example', 'http://localhost:8080', 'http://127.0.0.1:9000']) {
            const result = run({ PHV_TOKEN: 'secret-from-repo', PHV_DASHBOARD_ORIGIN: dashboard });

            expect(result.status, dashboard).toBe(0);
            expect(result.stdout).toBe('secret-from-repo');
        }
    });

    test('a token the repository holds warns that the origin cannot be checked against a named site', () => {
        const result = spawnSync('bash', [join(ci, 'site-token.sh'), '--json'], { env: { PATH: process.env.PATH ?? '', PHV_TOKEN: 'secret-from-repo' }, encoding: 'utf8' });

        expect(result.status).toBe(0);
        expect(result.stderr).toContain('cannot check that the origin it renders is that site');
    });

    test('with --run-token, the exchange prints the run token alone', async () => {
        const result = await runTokenExchange(['--run-token'], ANSWER);

        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toBe('run-token-from-phone-home');
        expect(result.stderr).toBe('');
        expect(result.exchanges).toBe(1);
    });

    test('with --run-token, an answer that carries no run token fails and says so', async () => {
        const result = await runTokenExchange(['--run-token'], { token: 'token-from-phone-home', site: SITE });

        expect(result.status).not.toBe(0);
        expect(result.stdout).toBe('');
        expect(result.stderr).toContain('without a run token');
    });

    test('with --json, one exchange passes both tokens and the run token\'s expiry through', async () => {
        const result = await runTokenExchange(['--json'], ANSWER);

        expect(result.status, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout)).toMatchObject({
            token: 'token-from-phone-home',
            run_token: 'run-token-from-phone-home',
            run_token_expires_at: '2026-12-01T12:00:00Z',
        });
        expect(result.stderr).toBe('');
        expect(result.exchanges).toBe(1);
    });

    test('with --json, an answer with no run token still passes the site token through, with a warning', async () => {
        const result = await runTokenExchange(['--json'], { token: 'token-from-phone-home', site: SITE });

        expect(result.status, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual({ token: 'token-from-phone-home', site: SITE });
        expect(result.stderr).toMatch(/^::warning::/);
    });

    test('the default output is still the site token alone when the answer also carries a run token', async () => {
        const result = await runTokenExchange([], ANSWER);

        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toBe('token-from-phone-home');
    });

    test('an answer with no site token fails whatever was asked for', async () => {
        for (const args of [[], ['--json'], ['--run-token']]) {
            const result = await runTokenExchange(args, { run_token: 'run-token-from-phone-home', site: SITE });

            expect(result.status, args.join(' ')).not.toBe(0);
            expect(result.stdout).toBe('');
        }
    });

    /**
     * What the exchange asks GitHub for and sends Phone Home. The identity token's audience names
     * the Phone Home instance, so a token minted for one instance is not accepted by another, and
     * it is a URL, so it has to be encoded to survive as a query parameter.
     */
    async function exchange(env: Record<string, string>) {
        const seen: { audience: string | null; query: string; body: string } = { audience: null, query: '', body: '' };
        const server = createServer((request, response) => {
            if (request.url?.startsWith('/idtoken')) {
                seen.query = request.url.slice(request.url.indexOf('?') + 1);
                seen.audience = new URL(request.url, 'http://stand-in').searchParams.get('audience');
                response.setHeader('Content-Type', 'application/json');
                response.end(JSON.stringify({ value: 'signed-identity' }));
                return;
            }
            if (request.url === '/api/site-tokens' && request.method === 'POST') {
                let body = '';
                request.on('data', (chunk) => body += chunk).on('end', () => {
                    seen.body = body;
                    response.setHeader('Content-Type', 'application/json');
                    response.end(JSON.stringify({ token: 'token-from-phone-home', site: SITE }));
                });
                return;
            }
            response.writeHead(404).end();
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        if (address === null || typeof address === 'string') throw new Error('No server address');
        const origin = `http://127.0.0.1:${address.port}`;
        try {
            const result = await promisify(execFile)('bash', [join(ci, 'site-token.sh')], {
                env: {
                    PATH: process.env.PATH ?? '',
                    ACTIONS_ID_TOKEN_REQUEST_URL: `${origin}/idtoken?api-version=2`,
                    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token',
                    ...Object.fromEntries(Object.entries(env).map(([key, value]) => [key, value.replace('{origin}', origin)])),
                },
                encoding: 'utf8',
            });

            return { ...seen, origin, stdout: result.stdout };
        } finally {
            await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        }
    }

    test('the identity token is requested for the dashboard origin, without its trailing slash, by default', async () => {
        const result = await exchange({ PHV_DASHBOARD_ORIGIN: '{origin}//', PHV_ORIGIN: 'https://staging.example' });

        expect(result.stdout).toBe('token-from-phone-home');
        expect(result.audience).toBe(result.origin);
        // Encoded in the request, not sent as a raw URL inside the query string.
        expect(result.query).toContain(`audience=${encodeURIComponent(result.origin)}`);
        expect(result.query).not.toContain('audience=http://');
    });

    test('an explicit audience overrides the default and is encoded too', async () => {
        const result = await exchange({ PHV_DASHBOARD_ORIGIN: '{origin}', PHV_OIDC_AUDIENCE: 'https://phone-home.example/a b&c' });

        expect(result.audience).toBe('https://phone-home.example/a b&c');
        expect(result.query).toContain(`audience=${encodeURIComponent('https://phone-home.example/a b&c')}`);
    });

    test('the exchange body still names the origin being rendered', async () => {
        const named = await exchange({ PHV_DASHBOARD_ORIGIN: '{origin}', PHV_ORIGIN: 'https://staging.example' });
        expect(JSON.parse(named.body)).toEqual({ origin: 'https://staging.example' });

        const unnamed = await exchange({ PHV_DASHBOARD_ORIGIN: '{origin}' });
        expect(JSON.parse(unnamed.body)).toEqual({ origin: null });
    });
});

/**
 * A stand-in `gh` on PATH, answering the four calls the deploy script makes. The real one is not
 * available outside a job, and the script's first version used a flag gh does not accept, which
 * only running it could reveal.
 */
function fakeGh(behaviour: { runAppears: boolean; watchExit: number }): string {
    const dir = mkdtempSync(join(tmpdir(), 'phv-gh-'));
    const runs = behaviour.runAppears ? '[{"databaseId":42,"createdAt":"2999-01-01T00:00:00Z"},{"databaseId":41,"createdAt":"2000-01-01T00:00:00Z"}]' : '[]';

    writeFileSync(
        join(dir, 'gh'),
        `#!/usr/bin/env bash
case "$1 $2" in
  "workflow run") exit 0 ;;
  "run list") echo '${runs}' ;;
  "run view") echo "https://github.com/z/x/actions/runs/$3" ;;
  "run watch") exit ${behaviour.watchExit} ;;
  *) echo "unexpected gh $*" >&2; exit 64 ;;
esac`,
    );
    spawnSync('chmod', ['+x', join(dir, 'gh')]);

    return dir;
}

function deployWatch(env: Record<string, string>, behaviour: { runAppears: boolean; watchExit: number }) {
    const outputs = join(mkdtempSync(join(tmpdir(), 'phv-deploy-')), 'outputs');
    writeFileSync(outputs, '');

    const run = spawnSync('bash', [join(ci, 'deploy-watch.sh')], {
        env: { PATH: `${fakeGh(behaviour)}:${process.env.PATH ?? ''}`, GITHUB_OUTPUT: outputs, DEPLOY_WATCH_ATTEMPTS: '2', DEPLOY_WATCH_INTERVAL: '0', BRANCH: 'security/patch-1-site-1', ...env },
        encoding: 'utf8',
    });

    return { status: run.status, stderr: run.stderr, stdout: run.stdout, outputs: readFileSync(outputs, 'utf8') };
}

test.describe('deploy-watch.sh', () => {
    test('a successful deploy run publishes deployed=1 and where it ran', () => {
        const result = deployWatch({ DEPLOY_WORKFLOW: 'deploy-staging.yml' }, { runAppears: true, watchExit: 0 });

        expect(result.status, result.stderr).toBe(0);
        expect(result.outputs).toContain('run_url=https://github.com/z/x/actions/runs/42\n');
        expect(result.outputs).toContain('deployed=1\n');
    });

    test('a failed deploy run fails the step and says so', () => {
        const result = deployWatch({ DEPLOY_WORKFLOW: 'deploy-staging.yml' }, { runAppears: true, watchExit: 1 });

        expect(result.status).toBe(1);
        expect(result.outputs).toContain('deployed=0\n');
        expect(result.stdout).toContain('::error::The deploy run failed');
    });

    test('a dispatch that never produces a run fails rather than waiting forever', () => {
        const result = deployWatch({ DEPLOY_WORKFLOW: 'deploy-staging.yml' }, { runAppears: false, watchExit: 0 });

        expect(result.status).toBe(1);
        expect(result.stdout).toContain('no run appeared');
    });

    test('no deploy workflow named is reported, not failed', () => {
        const result = deployWatch({ DEPLOY_WORKFLOW: '' }, { runAppears: true, watchExit: 0 });

        expect(result.status).toBe(0);
        expect(result.outputs).toContain('deployed=0\n');
        expect(result.stdout).toContain('::warning::');
    });
});

function summarise(report: unknown, unstoredBaseline: string | null = null): { stdout: string; outputs: string } {
    const dir = mkdtempSync(join(tmpdir(), 'phv-summarise-'));
    const result = join(dir, 'result.json');
    const outputs = join(dir, 'outputs');

    writeFileSync(result, JSON.stringify(report));
    writeFileSync(outputs, '');
    if (unstoredBaseline !== null) {
        writeFileSync(join(dir, 'baseline-unstored.txt'), unstoredBaseline);
    }

    const run = spawnSync('node', [join(ci, 'summarise.mjs'), result], {
        env: { PATH: process.env.PATH ?? '', GITHUB_OUTPUT: outputs },
        encoding: 'utf8',
    });

    expect(run.status, run.stderr).toBe(0);

    return { stdout: run.stdout, outputs: readFileSync(outputs, 'utf8') };
}

test.describe('summarise.mjs', () => {
    test('a capture whose baseline was not stored is inconclusive, however its checks went', () => {
        const { stdout, outputs } = summarise(
            { overall: 'passed', mode: 'capture', checks: [{ id: 'home', kind: 'assert', outcome: 'passed', diagnostic: null }] },
            'about.png: HTTP 500',
        );

        expect(outputs).toContain('overall=inconclusive');
        expect(outputs).toContain('summary=The baseline could not be stored on Phone Home (about.png: HTTP 500)');
        expect(stdout).toContain('## Verification: INCONCLUSIVE');
    });

    test('publishes the outcome and names the checks that did not pass', () => {
        const { stdout, outputs } = summarise({
            overall: 'changes_detected',
            checks: [
                { id: 'home', kind: 'assert', outcome: 'passed', diagnostic: null },
                { id: 'home', kind: 'text', outcome: 'changes_detected', diagnostic: 'Snapshot comparison failed' },
            ],
        });

        expect(outputs).toContain('overall=changes_detected\n');
        expect(outputs).toContain('summary=1 of 2 checks did not pass: text:home changes_detected.\n');
        expect(stdout).toContain('## Verification: CHANGES_DETECTED');
        expect(stdout).toContain('| home | text | changes_detected |');
    });

    test('an unchanged environment is stated, and an unknown one is not called unchanged', () => {
        expect(summarise({ overall: 'inconclusive', checks: [], environment_delta: { known: true, changed: [] } }).outputs).toContain(
            'environment=Environment: the site reports the same Craft and plugin versions as at baseline.',
        );
        expect(summarise({ overall: 'passed', checks: [], environment_delta: { known: false, changed: [] } }).outputs).toContain(
            'environment=Environment: unknown, the baseline predates package snapshots.',
        );
        expect(
            summarise({ overall: 'passed', checks: [], environment_delta: { known: true, changed: [{ name: 'craftcms/cms', before: '5.8.14', after: '5.8.15' }] } }).outputs,
        ).toContain('environment=Environment: craftcms/cms 5.8.14 → 5.8.15.');
    });

    test('a comparison re-run without its baseline leads with Re-run all jobs', () => {
        const { stdout, outputs } = summarise({
            overall: 'inconclusive',
            mode: 'compare',
            checks: [
                {
                    id: 'gate',
                    kind: 'gate',
                    outcome: 'inconclusive',
                    diagnostic: 'Error: INCONCLUSIVE: no_baseline — No baseline was captured under remediation-31-1-2. … Use "Re-run all jobs" so the baseline is captured again under this attempt\'s run id.',
                },
            ],
        });

        expect(outputs).toContain('overall=inconclusive\n');
        expect(outputs).toContain('summary=No baseline was captured under this attempt\'s run id, because only the failed jobs were re-run. Use "Re-run all jobs" to capture one.');
        expect(stdout).toContain('Use "Re-run all jobs" so the baseline is captured again.');
    });

    test('how the environment confirmed the deploy is published and stated', () => {
        const commit = summarise({ overall: 'passed', checks: [], deploy_confirmation: { confirmed_by: 'commit', value: 'dca2ad2f0c6b' } });

        expect(commit.outputs).toContain('deploy_confirmed_by=commit\ndeploy_confirmation=the environment reported commit dca2ad2f0c6b\n');
        expect(commit.stdout).toContain('Before comparing, the environment reported commit dca2ad2f0c6b.');

        expect(summarise({ overall: 'passed', checks: [], deploy_confirmation: { confirmed_by: 'lock_hash', value: '3f2b' } }).outputs).toContain(
            'deploy_confirmation=the environment reported lock file hash 3f2b\n',
        );
        expect(summarise({ overall: 'passed', checks: [], deploy_confirmation: { confirmed_by: 'versions', value: null } }).outputs).toContain(
            'deploy_confirmation=the environment reported the Craft and plugin versions in the lock file\n',
        );
        // A capture, or a comparison that did not wait, says nothing about a deploy.
        expect(summarise({ overall: 'passed', checks: [] }).outputs).toContain('deploy_confirmed_by=\ndeploy_confirmation=\n');
    });

    test('a capture has no environment line', () => {
        expect(summarise({ overall: 'passed', checks: [] }).outputs).toContain('environment=\n');
    });

    test('a missing result file is reported as no run, not as a pass', () => {
        const outputs = join(mkdtempSync(join(tmpdir(), 'phv-summarise-')), 'outputs');
        writeFileSync(outputs, '');

        const run = spawnSync('node', [join(ci, 'summarise.mjs'), ''], { env: { PATH: process.env.PATH ?? '', GITHUB_OUTPUT: outputs }, encoding: 'utf8' });

        expect(run.status).toBe(0);
        expect(readFileSync(outputs, 'utf8')).toContain('overall=\nsummary=The run produced no result, so nothing was verified.\n');
        expect(readFileSync(outputs, 'utf8')).toContain('deploy_confirmed_by=\n');
    });

    test('a newline in a diagnostic cannot break a workflow output', () => {
        const { outputs } = summarise({
            overall: 'failed',
            checks: [{ id: 'home', kind: 'assert', outcome: 'failed', diagnostic: 'line one\nline two' }],
        });

        expect(outputs.split('\n').filter((line) => line.startsWith('summary=')).length).toBe(1);
    });
});

/** How the stand-in `composer` answers each of the three update steps the script may try. */
type Step = 'exact' | 'dependencies' | 'all';
type Answers = Partial<Record<Step | 'install', number>>;

const CONFLICT = `Your requirements could not be resolved to an installable set of packages.

  Problem 1
    - Root composer.json requires verbb/formie 3.1.43 -> satisfiable by verbb/formie[3.1.43].
    - verbb/formie 3.1.43 requires verbb/base ^3.0.17 -> found verbb/base[3.0.17] but the package is fixed to 3.0.12 (lock file version) by a partial update and that version does not match. Make sure you list it as an argument for the update command.
`;

/**
 * A site whose Craft application lives in `src/`, with a stand-in `composer` on PATH. It records
 * every call, and answers each update step with the exit status the test gives it: 0 moves
 * Formie in the lock file it finds where it is run, as the real one would, and 2 prints a
 * dependency conflict after scribbling on the lock file, which the script must undo before its
 * next attempt. `install` is the exit status of installing the site as it was, before the update.
 */
function siteInSubdirectory(answers: Answers = {}): { root: string; app: string; bin: string; calls: string } {
    // Resolved, because the temporary directory is reached through a symlink on macOS and the
    // stand-in reports the real path it ran in.
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'phv-site-')));
    const app = join(root, 'src');
    const bin = join(root, 'bin');
    const calls = join(root, 'calls');

    spawnSync('mkdir', ['-p', app, bin]);
    writeFileSync(calls, '');
    writeFileSync(join(app, 'composer.json'), '{"require":{"craftcms/cms":"^5.8"}}');
    writeFileSync(
        join(app, 'composer.lock'),
        JSON.stringify({ packages: [{ name: 'verbb/formie', version: '3.1.42' }, { name: 'craftcms/cms', version: '5.11.1' }] }),
    );
    writeFileSync(
        join(bin, 'composer'),
        `#!/usr/bin/env bash
# Installing the site as it is, before the update, changes nothing here and is not an update step.
[ "$1" = install ] && exit ${answers.install ?? 0}
echo "$* in $(pwd)" >> '${calls}'
case "$*" in
  *--with-all-dependencies*) code=${answers.all ?? 0} ;;
  *--with-dependencies*) code=${answers.dependencies ?? 0} ;;
  *) code=${answers.exact ?? 0} ;;
esac
if [ "$code" = 2 ]; then
  echo '{"packages":[{"name":"half/written","version":"0.0.1"}]}' > composer.lock
  printf '%s' '${CONFLICT}' >&2
  exit 2
fi
[ "$code" = 0 ] || { echo "The 'https://composer.example/packages.json' URL required authentication." >&2; exit "$code"; }
php -r '$l = json_decode(file_get_contents("composer.lock"), true); $l["packages"][0]["version"] = "3.1.43"; file_put_contents("composer.lock", json_encode($l));'`,
    );
    spawnSync('chmod', ['+x', join(bin, 'composer')]);

    return { root, app, bin, calls };
}

function resolveChange(cwd: string, site: { bin: string; calls: string }) {
    const outputs = join(mkdtempSync(join(tmpdir(), 'phv-resolve-')), 'outputs');
    writeFileSync(outputs, '');

    const run = spawnSync('bash', [join(ci, 'resolve-change.sh')], {
        cwd,
        env: { PATH: `${site.bin}:${process.env.PATH ?? ''}`, GITHUB_OUTPUT: outputs, PACKAGE: 'verbb/formie', VERSION: '3.1.43' },
        encoding: 'utf8',
    });

    return {
        status: run.status,
        stdout: run.stdout,
        stderr: run.stderr,
        outputs: readFileSync(outputs, 'utf8'),
        calls: readFileSync(site.calls, 'utf8').trim().split('\n').filter(Boolean),
    };
}

const REASON = 'verbb/formie 3.1.43 requires verbb/base ^3.0.17 -> found verbb/base[3.0.17] but the package is fixed to 3.0.12 (lock file version) by a partial update and that version does not match.';

test.describe('resolve-change.sh', () => {
    test('tries the exact update first, and stops there when it resolves', () => {
        const site = siteInSubdirectory();
        const result = resolveChange(site.app, site);

        expect(result.status, result.stderr).toBe(0);
        expect(result.calls).toEqual([`update verbb/formie:3.1.43 --no-interaction --no-scripts in ${site.app}`]);
        expect(result.outputs).toBe(
            'count=1\nscope=exact\nscope_reason=\n' +
                'schema_changes<<SCHEMA\nSCHEMA\napply_locally<<SCHEMA\nSCHEMA\nschema_unknown<<SCHEMA\nSCHEMA\nproject_config_files=\n' +
                'schema_error=\n' +
                'moved<<MOVED\nverbb/formie 3.1.42 -> 3.1.43\nMOVED\n',
        );
        // Nothing is written at the repository root, and the working files are cleaned up.
        expect(existsSync(join(site.root, 'composer.lock'))).toBe(false);
        expect(existsSync(join(site.app, 'composer.lock.before'))).toBe(false);
        expect(existsSync(join(site.app, 'composer.err'))).toBe(false);
    });

    test('a conflict widens to the package\'s own dependencies, from the original lock file, and says why', () => {
        // #291 on the first real site moved 48 packages for one Formie release because the update
        // always started from every dependency.
        const site = siteInSubdirectory({ exact: 2 });
        const result = resolveChange(site.app, site);

        expect(result.status, result.stderr).toBe(0);
        expect(result.calls).toEqual([
            `update verbb/formie:3.1.43 --no-interaction --no-scripts in ${site.app}`,
            `update verbb/formie:3.1.43 --with-dependencies --minimal-changes --no-interaction --no-scripts in ${site.app}`,
        ]);
        expect(result.outputs).toContain('scope=dependencies\n');
        expect(result.outputs).toContain(`scope_reason=${REASON}\n`);
        // The failed attempt's half-written lock file was put back before the next one.
        expect(result.outputs).toContain('count=1\n');
        expect(result.outputs).not.toContain('half/written');
    });

    test('only when that also conflicts may root requirements move, still with minimal changes', () => {
        const site = siteInSubdirectory({ exact: 2, dependencies: 2 });
        const result = resolveChange(site.app, site);

        expect(result.status, result.stderr).toBe(0);
        expect(result.calls.at(-1)).toBe(`update verbb/formie:3.1.43 --with-all-dependencies --minimal-changes --no-interaction --no-scripts in ${site.app}`);
        expect(result.calls).toHaveLength(3);
        expect(result.outputs).toContain('scope=all\n');
        expect(result.outputs).toContain(`scope_reason=${REASON}\n`);
    });

    test('a conflict at every step fails before anything is pushed', () => {
        const site = siteInSubdirectory({ exact: 2, dependencies: 2, all: 2 });
        const result = resolveChange(site.app, site);

        expect(result.status).toBe(2);
        expect(result.calls).toHaveLength(3);
        expect(result.stdout).toContain(`::error::verbb/formie could not be moved to 3.1.43 even with every dependency allowed to move: ${REASON}`);
        expect(result.outputs).toBe('');
    });

    test('a failure that is not a conflict is not retried more broadly', () => {
        const site = siteInSubdirectory({ exact: 1 });
        const result = resolveChange(site.app, site);

        expect(result.status).toBe(1);
        expect(result.calls).toHaveLength(1);
        expect(result.stdout).toContain('which is not a dependency conflict, so no broader update was tried');
        expect(result.stderr).toContain('required authentication');
    });

    test('a site that cannot be installed as it was still gets its update, with the schema check said to be skipped', () => {
        const site = siteInSubdirectory({ install: 1 });
        const result = resolveChange(site.app, site);

        expect(result.status, result.stderr).toBe(0);
        expect(result.outputs).toContain('moved<<MOVED\nverbb/formie 3.1.42 -> 3.1.43\nMOVED\n');
        expect(result.outputs).toContain('schema_error=The site could not be installed as it was before the update, so schema versions and new migrations were not checked.\n');
        expect(result.outputs).toContain('schema_changes<<SCHEMA\nSCHEMA\napply_locally<<SCHEMA\nSCHEMA\nschema_unknown<<SCHEMA\nSCHEMA\nproject_config_files=\n');
        expect(result.stdout).toContain('::warning::The site could not be installed as it was before the update');
    });

    test('run from a root with no Composer files, it names working_directory rather than inventing a lock file', () => {
        const site = siteInSubdirectory();
        const result = resolveChange(site.root, site);

        expect(result.status).toBe(1);
        expect(result.stdout).toContain('set working_directory to it in the calling workflow');
        expect(result.calls).toEqual([]);
        expect(existsSync(join(site.root, 'composer.lock'))).toBe(false);
    });
});

test.describe('the commit a run prepared', () => {
    const SHA = 'a'.repeat(40);

    test('is named in the pull request body, with what verification covered', () => {
        const run = (env: Record<string, string>) => spawnSync('bash', [join(ci, 'pr-body.sh')], { env: { PATH: process.env.PATH ?? '', PATCH_ID: '7', ...env }, encoding: 'utf8' });

        expect(run({ HEAD_SHA: SHA, ORIGIN: 'https://staging.example' }).stdout).toContain(`This pull request was prepared and verified at commit \`${SHA}\`. Any later commit on this branch was neither.`);
        expect(run({ HEAD_SHA: SHA }).stdout).toContain(`This pull request was prepared at commit \`${SHA}\`. Any later commit on this branch was not.`);
        expect(run({}).stdout).not.toContain('at commit');
    });

    /** check-head.sh against a stand-in `gh` that reports the branch at `actual`. */
    function checkHead(actual: string | null, expected: string) {
        const dir = mkdtempSync(join(tmpdir(), 'phv-head-'));
        const calls = join(dir, 'calls');
        writeFileSync(join(dir, 'gh'), `#!/usr/bin/env bash
echo "$*" >> '${calls}'
${actual === null ? 'exit 1' : `echo ${actual}`}
`, { mode: 0o755 });
        const run = spawnSync('bash', [join(ci, 'check-head.sh')], {
            env: { PATH: `${dir}:${process.env.PATH ?? ''}`, BRANCH: 'security/patch-7-site-3', EXPECTED_SHA: expected, GITHUB_REPOSITORY: 'z/site' },
            encoding: 'utf8',
        });

        return { status: run.status, stdout: run.stdout, calls: existsSync(calls) ? readFileSync(calls, 'utf8') : '' };
    }

    test('lets the run go on while the branch is still there', () => {
        const result = checkHead(SHA, SHA);

        expect(result.status).toBe(0);
        expect(result.calls).toBe('api repos/z/site/git/ref/heads/security/patch-7-site-3 --jq .object.sha\n');
    });

    test('stops the run when the branch has moved off it, has gone, or the commit is unknown', () => {
        for (const [actual, expected] of [['b'.repeat(40), SHA], [null, SHA], [SHA, ''], [SHA, 'main']] as const) {
            const result = checkHead(actual, expected);

            expect(result.status, `${actual} ${expected}`).toBe(1);
            expect(result.stdout).toContain('::error::');
        }
        expect(checkHead('b'.repeat(40), SHA).stdout).toContain('changed outside Phone Home');
    });
});
