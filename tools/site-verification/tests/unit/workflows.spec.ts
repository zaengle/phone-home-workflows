import { expect, test } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * The invariants the remediation workflow is built on, read off the file rather than trusted to
 * a comment. Each one is a way the pipeline could quietly start proving less than it says: the
 * two halves of the verification naming different bundles, a comparison running against a
 * baseline that never sealed, or a comparison of an environment the change never reached.
 */
const workflows = new URL('../../../../.github/workflows/', import.meta.url).pathname;
const remediate = readFileSync(`${workflows}remediate.yml`, 'utf8');
const verification = readFileSync(`${workflows}site-verification.yml`, 'utf8');

/** The text of one top-level job, from its key to the next job's key. */
function job(name: string): string {
    const start = remediate.indexOf(`\n  ${name}:\n`);
    const rest = remediate.slice(start + 1);
    const next = rest.slice(1).search(/\n {2}[a-z_]+:\n/);

    return next === -1 ? rest : rest.slice(0, next + 1);
}

/** The text of site-verification.yml's one job. */
function verificationJob(): string {
    return verification.slice(verification.indexOf('\njobs:\n  verify:\n'));
}

/** A job's own `permissions:` block as a map, or null when it declares none. */
function permissions(text: string): Record<string, string> | null {
    const block = text.match(/\n {4}permissions:(?: (\{\}))?\n((?: {6}[a-z-]+: [a-z]+\n)*)/);
    if (!block) return null;

    return Object.fromEntries([...block[2].matchAll(/ {6}([a-z-]+): ([a-z]+)\n/g)].map((match) => [match[1], match[2]]));
}

/** A job's text without its comment lines, so a comment that names a command is not mistaken for it. */
function code(text: string): string {
    return text.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
}

/** Every top-level job name in a workflow. */
function jobNames(workflow: string): string[] {
    const jobs = workflow.slice(workflow.indexOf('\njobs:\n'));

    return [...jobs.matchAll(/\n {2}([a-z_]+):\n/g)].map((match) => match[1]);
}

/** The `verify` job's `if:` line. */
const verifyCondition = job('verify').match(/\n {4}if: (.*)\n/)?.[1] ?? '';

test('both halves of the verification build the same run id, new for every attempt', () => {
    // Built in each job rather than passed out of `check`: "Re-run failed jobs" does not repeat a
    // job that succeeded, so an id minted there kept the first attempt's number on the pilot's
    // re-run. Every job in one attempt shares `github.run_attempt`, so the halves still agree.
    const passed = [...remediate.matchAll(/^ {6}run_id: (.*)$/gm)].map((match) => match[1]);

    expect(passed).toEqual([
        'remediation-${{ inputs.patch_id }}-${{ github.run_id }}-${{ github.run_attempt }}',
        'remediation-${{ inputs.patch_id }}-${{ github.run_id }}-${{ github.run_attempt }}',
    ]);
    expect(job('baseline')).toContain(passed[0]);
    expect(job('verify')).toContain(passed[1]);
    expect(remediate).not.toContain('outputs.run_id');
});

test('the comparison only runs against a baseline whose capture passed', () => {
    expect(verifyCondition).toContain("needs.baseline.outputs.overall == 'passed'");
});

test('the comparison only runs after the deploy succeeded', () => {
    expect(verifyCondition).toContain("needs.deploy.result == 'success'");
    expect(verifyCondition).toContain("needs.deploy.outputs.deployed == '1'");
});

test('the deploy requires a sealed baseline stored on Phone Home', () => {
    expect(job('deploy')).toContain("needs.baseline.outputs.overall == 'passed'");
});

test('the comparison expects the site to have changed', () => {
    expect(job('verify')).toContain('expect_change: true');
});

test('the pull request is opened whatever the verification concluded, as long as a branch was pushed', () => {
    const condition = job('pull_request').match(/\n {4}if: (.*)\n/)?.[1] ?? '';

    expect(condition).toContain('always()');
    expect(condition).toContain("needs.push.result == 'success'");
    expect(remediate).not.toContain('continue-on-error');
});

test('the runner is always the commit the workflow file was read from, and a caller cannot choose another', () => {
    // `job.workflow_sha` is the documented context; `github.job_workflow_sha` does not exist and
    // an earlier version of this file asserted it into place.
    expect(remediate).not.toContain('job_workflow_sha');
    for (const workflow of [remediate, verification]) {
        expect(workflow).not.toContain('runner_ref');
        expect(workflow).not.toContain('RUNNER_REF');
    }
    // Every checkout of the runner (check, prepare, push, deploy and pull_request, and the
    // verification job) takes the workflow's own commit directly.
    for (const [workflow, count] of [[remediate, 5], [verification, 1]] as const) {
        expect(workflow.match(/^\s+repository: zaengle\/phone-home-workflows$/gm)?.length ?? 0).toBe(count);
        expect(workflow.match(/^\s+repository: zaengle\/phone-home-workflows\n\s+(?:#.*\n\s+)*ref: \$\{\{ job\.workflow_sha \}\}$/gm)?.length ?? 0).toBe(count);
    }
});

test('each runner checkout is followed by a check that it is the workflow\'s own commit', () => {
    const jobs: [string, string, string][] = [
        ['check', job('check'), 'runner'],
        ['prepare', job('prepare'), '.phonehome-runner'],
        ['push', job('push'), '.phonehome-runner'],
        ['deploy', job('deploy'), 'runner'],
        ['pull_request', job('pull_request'), 'runner'],
        ['verify (site-verification.yml)', verificationJob(), 'runner'],
    ];
    for (const [name, text, path] of jobs) {
        const steps = text.split(/\n {6}- /);
        const checkout = steps.findIndex((step) => step.includes('repository: zaengle/phone-home-workflows'));
        expect(checkout, name).toBeGreaterThan(-1);
        // The very next step, before anything from the runner runs or any token is obtained.
        expect(steps[checkout + 1], name).toMatch(/^name: Check the runner is this workflow's own commit\n/);
        expect(steps[checkout + 1], name).toContain('EXPECTED: ${{ job.workflow_sha }}');
        expect(steps[checkout + 1], name).toContain(`git -C ${path} rev-parse HEAD`);
    }

    const script = stepScript(verificationJob(), "Check the runner is this workflow's own commit");
    const repo = mkdtempSync(join(tmpdir(), 'phv-runner-'));
    const git = (...args: string[]) => spawnSync('git', ['-C', join(repo, 'runner'), '-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { encoding: 'utf8' });
    spawnSync('git', ['init', '-q', join(repo, 'runner')]);
    git('commit', '-q', '--allow-empty', '-m', 'one');
    const head = git('rev-parse', 'HEAD').stdout.trim();
    const check = (expected: string) => spawnSync('bash', ['-e', '-c', script], { cwd: repo, env: { PATH: process.env.PATH ?? '', EXPECTED: expected }, encoding: 'utf8' });

    expect(check(head).status).toBe(0);
    const other = check('0'.repeat(40));
    expect(other.status).toBe(1);
    expect(other.stdout).toContain('::error::');
});

test('no job that pushes nothing keeps a token in a checkout', () => {
    // `check` deletes a leftover branch and `push` pushes the remediation; nothing else writes.
    for (const name of jobNames(remediate).filter((name) => !['check', 'push'].includes(name))) {
        const checkouts = job(name).split(/\n {6}- /).filter((step) => /uses: actions\/checkout@/.test(step));
        for (const step of checkouts) {
            expect(step, name).toContain('persist-credentials: false');
        }
    }
    for (const step of verificationJob().split(/\n {6}- /).filter((step) => /uses: actions\/checkout@/.test(step))) {
        expect(step).toContain('persist-credentials: false');
    }
});

test('setup-php is handed no token in the job that runs Composer', () => {
    expect(job('prepare')).toMatch(/uses: shivammathur\/setup-php@[0-9a-f]{40}.*\n\s+with:\n(?:\s+.*\n)*?\s+github-token: ''\n/);
});

test('the runner\'s dependencies are installed without running their install scripts', () => {
    expect(code(verificationJob())).toContain('run: npm ci --ignore-scripts');
    expect(code(verificationJob())).not.toMatch(/run: npm ci\s*$/m);
});

test('the comparison is told which package must have moved', () => {
    expect(job('verify')).toContain('expect_package: ${{ inputs.package }}');
    expect(job('verify')).toContain('expect_version: ${{ inputs.version }}');
});

test('a branch left by a failed run is picked up rather than declined', () => {
    expect(job('prepare')).toContain("if: needs.check.outputs.existing == '0'");
    expect(job('deploy')).toContain("needs.prepare.result == 'skipped'");
    expect(job('pull_request')).toContain("needs.check.outputs.has_pr == '0'");
});

test('a branch whose pull request already merged or closed is recreated rather than reused', () => {
    // The pilot hit this: the branch from a merged pull request was never deleted, the next dispatch
    // picked it up as a run to resume, and GitHub refused a pull request with no commits between it
    // and main. Only a branch with no finished pull request behind it is resumed.
    const check = job('check');

    expect(check).toContain('gh pr list --head "$BRANCH" --state closed');
    expect(check).toContain('git push origin --delete "$BRANCH"');
    expect(check).toContain('existing=0');
    // The open check still comes first, so a branch with an open pull request is left alone.
    expect(check.indexOf('--state open')).toBeLessThan(check.indexOf('--state closed'));
});

test('the wrapper publishes the outcome for callers rather than leaving them a job status', () => {
    for (const output of ['overall', 'summary', 'environment']) {
        expect(verification).toContain(`value: \${{ jobs.verify.outputs.${output} }}`);
        expect(verification).toContain(`${output}: \${{ steps.summary.outputs.${output} }}`);
    }
});

test('a run can prove its identity in place of a secret', () => {
    for (const name of ['baseline', 'verify', 'pull_request']) {
        expect(permissions(job(name))).toMatchObject({ 'id-token': 'write' });
    }
    expect(permissions(verificationJob())).toMatchObject({ 'id-token': 'write' });
    expect(verification).toMatch(/phonehome_token:\n(?:.*\n)*? {8}required: false/);
});

test('a dispatch with no environment skips the pair and still opens the pull request', () => {
    // Phone Home sends an empty origin for a site that cannot deploy. Nothing may then be captured
    // or compared, and the pull request job must not depend on either having run.
    // The input's own block, from its key to the next key at the same depth, so a `required: false`
    // on a later input cannot satisfy this.
    const verifyOrigin = remediate.match(/\n {6}verify_origin:\n((?: {8}.*\n)+)/)?.[1] ?? '';
    expect(verifyOrigin).toContain('required: false');
    expect(job('baseline')).toContain("if: needs.check.outputs.has_pr == '0' && inputs.verify_origin != ''");
    expect(job('pull_request').match(/\n {4}if: (.*)\n/)?.[1]).not.toContain('needs.baseline');
    expect(job('pull_request').match(/\n {4}if: (.*)\n/)?.[1]).not.toContain('needs.verify');
});

test('a pushed branch gets its pull request even when Phone Home cannot be reached', () => {
    expect(job('pull_request')).toContain('site-token.sh --json || true');
    expect(job('pull_request')).toContain("if: steps.pr.outputs.url != '' && env.PHV_DASHBOARD_TOKEN != ''");
});

test('the nested verification workflow is taken from the remediation workflow commit', () => {
    expect(remediate.match(/uses: \.\/\.github\/workflows\/site-verification\.yml/g)?.length ?? 0).toBe(2);
    expect(remediate).not.toMatch(/site-verification\.yml@/);
});

test('every third-party action is pinned to a full commit SHA', () => {
    // The organization requires it, and a tag can be moved under a workflow; a SHA cannot. The
    // repository's own reusable workflows are referenced by ref and are exempt from that policy.
    const files = ['remediate.yml', 'site-verification.yml', 'tests.yml'].map((name) => readFileSync(`${workflows}${name}`, 'utf8'));
    const examples = readFileSync(new URL('../../examples/deploy-staging.yml', import.meta.url).pathname, 'utf8');

    for (const text of [...files, examples]) {
        for (const match of text.matchAll(/^\s+(?:- )?uses: (\S+)/gm)) {
            const ref = match[1];
            if (ref.startsWith('zaengle/phone-home-workflows/') || ref.startsWith('./') || ref.startsWith('docker://')) {
                continue;
            }
            expect(ref, `${ref} is not pinned to a commit SHA`).toMatch(/@[0-9a-f]{40}$/);
        }
    }
});

test('a comparison waits for the environment to be running the commit, whatever started it', () => {
    // On the pilot the pair ran on the push to main and reported before the host had deployed it.
    // The wait lives in the reusable workflow, so no caller can start a comparison without it.
    expect(verification).toMatch(/if: inputs\.mode == 'compare'\n\s+uses: actions\/checkout@[0-9a-f]{40}.*\n\s+with:\n\s+ref: \$\{\{ inputs\.lock_ref \|\| github\.sha \}\}/);
    expect(verification).toContain("PHV_EXPECT_LOCK: ${{ inputs.mode == 'compare' && format('../../../site/{0}', inputs.lock_path) || '' }}");
    expect(verification).toContain('PHV_DEPLOY_TIMEOUT: ${{ inputs.deploy_timeout }}');
    // The remediation's own comparison is of the commit the run prepared or adopted, not of the
    // commit the dispatch ran on, and not of the branch, which could have moved since.
    expect(job('verify')).toContain('lock_ref: ${{ needs.push.outputs.head_sha || needs.check.outputs.head_sha }}');
    expect(job('verify')).toMatch(/needs: \[[^\]]*\bpush\b[^\]]*\]/);
});

test('a re-run updates the open pull request rather than failing to open a second', () => {
    const pullRequest = job('pull_request');

    expect(pullRequest).toContain('bash runner/tools/site-verification/ci/open-pr.sh');
    expect(pullRequest).not.toContain('gh pr create');
    // Phone Home is told the URL the script published, whichever of the two it was.
    expect(pullRequest).toContain('PR_URL: ${{ steps.pr.outputs.url }}');
    expect(pullRequest).toContain('{pull_request_url: $url, site_id: $site_id}');
});

test('a re-run of a run redoes the verification even though its pull request is open', () => {
    // A new dispatch still leaves an open pull request alone. Without the attempt check, "Re-run all
    // jobs" found the pull request the first attempt opened and skipped every job.
    const check = job('check');

    expect(check).toContain('if [ "${open:-0}" -gt 0 ] && [ "$RUN_ATTEMPT" = "1" ]; then');
    expect(check.indexOf('$RUN_ATTEMPT" = "1"')).toBeLessThan(check.indexOf('--state closed'));
});

test('caller input is passed through the environment instead of inserted into shell source', () => {
    for (const workflow of [remediate, verification]) {
        const lines = workflow.split('\n');
        for (let index = 0; index < lines.length; index++) {
            const run = lines[index].match(/^ {8}run: (.*)$/);
            if (!run) continue;
            let script = run[1];
            if (script === '|') {
                while (index + 1 < lines.length && (/^ {10}/.test(lines[index + 1]) || lines[index + 1] === '')) {
                    script += `\n${lines[++index]}`;
                }
            }
            expect(script).not.toContain('${{');
        }
    }
});

test('the example callers pin the shared workflows to one release tag, never a branch', () => {
    // The pilot's callers named the feature branch, which has since been released and deleted. A
    // site copies these files, so what they reference is what a new site runs.
    const examples = ['remediate.yml', 'verify-on-deploy.yml'].map((name) => readFileSync(new URL(`../../examples/${name}`, import.meta.url).pathname, 'utf8'));
    const refs = examples.flatMap((text) => [...text.matchAll(/uses: zaengle\/phone-home-workflows\/\.github\/workflows\/[a-z-]+\.yml@(\S+)/g)].map((match) => match[1]));

    expect(refs).toHaveLength(3);
    expect(new Set(refs)).toEqual(new Set(['1.2.4']));
});

test('every step that touches composer.json or composer.lock runs inside working_directory', () => {
    // A site that keeps its Craft application in `src/` has no Composer files at the repository
    // root, so any step left at the root would fail there or write a lock file nobody deploys.
    const steps = [...job('prepare').split(/\n {6}- /).slice(1), ...job('push').split(/\n {6}- /).slice(1)];
    const touching = steps.filter((step) => /composer|resolve-change\.sh|check-change\.php/.test(step) && !step.startsWith('uses: shivammathur') && !/^(?:name: .*\n\s+)?uses: /.test(step));

    expect(touching.map((step) => step.match(/^name: (.*)/)?.[1])).toEqual(['Resolve the change', 'Stage the changed files', 'Apply the changed files', 'Check the content of the changed files', 'Push the branch']);

    for (const step of touching) {
        expect(step).toContain('working-directory: ${{ inputs.working_directory }}');
    }

    expect(job('prepare')).toContain('bash "$GITHUB_WORKSPACE/.phonehome-runner/tools/site-verification/ci/resolve-change.sh"');
    expect(job('push')).toContain('files="${prefix}composer.lock"$\'\\n\'"${prefix}composer.json"');
    expect(remediate).toMatch(/\n {6}working_directory:\n(?: {8}.*\n)*? {8}default: '\.'\n/);
    // The comparison waits for the lock file in the same directory.
    expect(job('verify')).toContain('lock_path: ${{ needs.check.outputs.lock_path }}');
});

test('the lock file path is spelled so the comparison checkout can match it', () => {
    // Taken from the workflow and run, because `./composer.lock` or `src//composer.lock` match no
    // file as a sparse-checkout pattern and the comparison would wait on a lock file it never read.
    const script = job('check').match(/- name: Locate the lock file\n(?:.*\n)*? {8}run: \|\n((?: {10}.*\n)+)/)?.[1].replace(/^ {10}/gm, '') ?? '';

    expect(script).not.toBe('');

    const lockPath = (dir: string) => {
        const outputs = join(mkdtempSync(join(tmpdir(), 'phv-lock-')), 'outputs');
        writeFileSync(outputs, '');
        spawnSync('bash', ['-c', script], { env: { PATH: process.env.PATH ?? '', GITHUB_OUTPUT: outputs, WORKING_DIRECTORY: dir } });

        return readFileSync(outputs, 'utf8');
    };

    for (const dir of ['.', './', '']) {
        expect(lockPath(dir)).toBe('lock_path=composer.lock\n');
    }

    for (const dir of ['src', 'src/', './src']) {
        expect(lockPath(dir)).toBe('lock_path=src/composer.lock\n');
    }
});

test('how far the Composer update reached is carried into the pull request body', () => {
    expect(job('prepare')).toContain('scope: ${{ steps.resolve.outputs.scope }}');
    expect(job('prepare')).toContain('scope_reason: ${{ steps.resolve.outputs.scope_reason }}');
    expect(job('pull_request')).toContain('SCOPE: ${{ needs.prepare.outputs.scope }}');
    expect(job('pull_request')).toContain('SCOPE_REASON: ${{ needs.prepare.outputs.scope_reason }}');
});

test('a branch whose update has to be applied locally is not deployed', () => {
    // Its new migrations write project config only the local run produces, so a deploy would leave
    // the environment in a state the eventual commit does not describe.
    expect(job('deploy').match(/\n {4}if: (.*)\n/)?.[1]).toContain("&& needs.prepare.outputs.apply_locally == ''");
});

test('what the schema check could not do is carried into the pull request body', () => {
    expect(job('prepare')).toContain('schema_unknown: ${{ steps.resolve.outputs.schema_unknown }}');
    expect(job('prepare')).toContain('schema_error: ${{ steps.resolve.outputs.schema_error }}');
    expect(job('pull_request')).toContain('SCHEMA_UNKNOWN: ${{ needs.prepare.outputs.schema_unknown }}');
    expect(job('pull_request')).toContain('SCHEMA_ERROR: ${{ needs.prepare.outputs.schema_error }}');
});

test('the pull request step can link the patch even when Phone Home could not be reached', () => {
    expect(job('pull_request')).toContain('DASHBOARD_ORIGIN: ${{ inputs.dashboard_origin }}');
    expect(remediate).not.toMatch(/patch #\$/);
});

test('the comparison is told the commit it waits for, and says how the deploy was confirmed', () => {
    expect(verification).toContain('PHV_EXPECT_COMMIT: ${{ steps.commit.outputs.sha }}');
    expect(verification).toContain('CHECKED_OUT: ${{ steps.lock.outputs.commit }}');

    for (const output of ['deploy_confirmed_by', 'deploy_confirmation']) {
        expect(verification).toContain(`value: \${{ jobs.verify.outputs.${output} }}`);
        expect(verification).toContain(`${output}: \${{ steps.summary.outputs.${output} }}`);
    }

    expect(job('pull_request')).toContain('DEPLOY_CONFIRMED_BY: ${{ needs.verify.outputs.deploy_confirmed_by }}');
    expect(job('pull_request')).toContain('DEPLOY_CONFIRMATION: ${{ needs.verify.outputs.deploy_confirmation }}');
    // A deploy workflow that failed is still a failed deploy, whatever the environment reports.
    expect(job('verify')).toContain("needs.deploy.result == 'success'");
});

test('the Playwright image matches the Playwright the runner installs', () => {
    // The runner launches the browser the container image ships, so the image and package.json
    // must name the same Playwright release. Dependabot bumps package.json alone; CI never
    // launches a browser, so only this test notices when the image is left behind.
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url).pathname, 'utf8')) as { devDependencies: Record<string, string> };
    const version = pkg.devDependencies['@playwright/test'];
    const compose = readFileSync(new URL('../../ddev/docker-compose.playwright.yaml', import.meta.url).pathname, 'utf8');

    expect(version).toMatch(/^\d+\.\d+\.\d+$/);

    for (const text of [verification, compose]) {
        const images = [...text.matchAll(/mcr\.microsoft\.com\/playwright:v([\d.]+)-/g)].map((match) => match[1]);

        expect(images.length).toBeGreaterThan(0);
        expect(new Set(images)).toEqual(new Set([version]));
    }
});

test('the Playwright image is pinned by digest, and CI and the DDEV service use the same one', () => {
    // A tag can be moved to different contents; a digest cannot. The two must also agree, so a
    // local baseline and a CI baseline are rendered by the same image.
    const compose = readFileSync(new URL('../../ddev/docker-compose.playwright.yaml', import.meta.url).pathname, 'utf8');
    const references = [verification, compose].flatMap((text) => [...text.matchAll(/image: (mcr\.microsoft\.com\/playwright:\S+)/g)].map((match) => match[1]));

    expect(references).toHaveLength(2);
    for (const reference of references) {
        expect(reference).toMatch(/^mcr\.microsoft\.com\/playwright:v[\d.]+-noble@sha256:[0-9a-f]{64}$/);
    }
    expect(new Set(references).size).toBe(1);
});

test('the example pair mints a run id Phone Home can link, unique per run', () => {
    // Phone Home reads the commit from the start of the run id; the GitHub run id keeps a push and a
    // run started by hand on the same commit apart. The first onboarded site hit both problems.
    const example = readFileSync(new URL('../../examples/verify-on-deploy.yml', import.meta.url).pathname, 'utf8');

    expect(example).toContain('run_id: ${{ github.sha }}-${{ github.run_id }}-${{ github.run_attempt }}');
    expect(example).toMatch(/run_id: \$\{\{ github\.sha \}\}-/);
    expect(example).toContain('${{ github.event.deployment.sha }}-deploy-${{ github.event.deployment.id }}');
    expect(example).not.toMatch(/`deploy-\$\{\{ github\.event\.deployment\.id \}\}`/);
});

test('the remediation title and commit message keep the format sites rely on', () => {
    // Sites recognise a remediation merge from these strings and read the patch, package and version
    // from them. A change here must be deliberate and called out as breaking, not discovered by a site.
    expect(job('pull_request')).toContain("TITLE: 'Security: ${{ inputs.package }} to ${{ inputs.version }}'");
    expect(job('push')).toContain('message="Security: $PACKAGE to $VERSION (Phone Home patch $PATCH_ID)"');
    expect(readFileSync(new URL('../../README.md', import.meta.url).pathname, 'utf8')).toContain('`security/patch-<patch>-site-<site>`');
});

test('a Cloudflare Access service token reaches the runner in both halves of a remediation', () => {
    for (const half of ['baseline', 'verify']) {
        expect(job(half)).toContain('cf_access_client_id: ${{ secrets.cf_access_client_id }}');
        expect(job(half)).toContain('cf_access_client_secret: ${{ secrets.cf_access_client_secret }}');
    }
    expect(verification).toContain('PHV_CF_ACCESS_CLIENT_ID: ${{ secrets.cf_access_client_id || env.PHV_CF_ACCESS_CLIENT_ID }}');
    expect(verification).toContain('PHV_CF_ACCESS_CLIENT_SECRET: ${{ secrets.cf_access_client_secret || env.PHV_CF_ACCESS_CLIENT_SECRET }}');
});

test('the Access pair Phone Home hands a run with the site token is masked before it is published', () => {
    // A site behind Access keeps its service token in Phone Home, which answers the token exchange
    // with it. The step reads the whole answer, and every value it publishes is masked first, so
    // neither the token nor the pair can appear in a log.
    const step = verification.slice(verification.indexOf('- name: Obtain the site token'), verification.indexOf('- name: ${{ inputs.mode'));

    expect(step).toContain('site-token.sh --json');
    expect(step).toContain('console.log("::add-mask::" + value)');
    expect(step).toContain('publish("PHV_TOKEN", answer.token)');
    expect(step).toContain('publish("PHV_RUN_TOKEN", answer.run_token)');
    expect(step).toContain('publish("PHV_CF_ACCESS_CLIENT_ID", access.client_id)');
    expect(step).toContain('publish("PHV_CF_ACCESS_CLIENT_SECRET", access.client_secret)');
    expect(step).toContain('if (access.client_id && access.client_secret)');
});

test('neither reusable workflow grants anything at the top, so every job states what it holds', () => {
    for (const workflow of [remediate, verification]) {
        expect(workflow).toMatch(/\npermissions: \{\}\n/);
        for (const name of jobNames(workflow)) {
            const text = workflow === remediate ? job(name) : verificationJob();
            expect(permissions(text), `${name} declares no permissions`).not.toBeNull();
        }
    }
});

test('no job that runs Composer holds a write permission or keeps a token in its checkout', () => {
    // `composer update` runs whatever code the site's Composer plugins carry, so the job that runs it
    // must not be able to push, and must not leave a token on disk for that code to find.
    const runsComposer = jobNames(remediate).filter((name) => /resolve-change\.sh|composer (?:update|install)|setup-php/.test(code(job(name))));

    expect(runsComposer).toEqual(['prepare']);

    for (const name of runsComposer) {
        const text = job(name);
        expect(Object.values(permissions(text) ?? {})).not.toContain('write');
        expect(text).not.toContain('git push');

        const checkouts = text.split(/\n {6}- /).filter((step) => /uses: actions\/checkout@/.test(step));
        expect(checkouts.length).toBeGreaterThan(0);
        for (const step of checkouts) {
            expect(step).toContain('persist-credentials: false');
        }
    }
});

test('only the jobs that run none of the site\'s code can write to the repository', () => {
    const writers = jobNames(remediate).filter((name) => permissions(job(name))?.contents === 'write');

    expect(writers).toEqual(['check', 'push']);

    for (const name of writers) {
        expect(code(job(name))).not.toMatch(/resolve-change\.sh|composer (?:update|install)|setup-php|npm (?:ci|install)/);
    }

    expect(permissions(job('push'))).toEqual({ contents: 'write' });
    expect(permissions(job('deploy'))).toEqual({ contents: 'read', actions: 'write' });
    expect(permissions(job('pull_request'))).toEqual({ contents: 'read', 'pull-requests': 'write', 'id-token': 'write' });
    expect(permissions(job('check'))).toEqual({ contents: 'write', 'pull-requests': 'read' });
    expect(permissions(verificationJob())).toEqual({ contents: 'read', 'id-token': 'write' });
});

test('the files Composer changed reach the push job as an artifact, and only that job pushes', () => {
    const upload = job('prepare').match(/uses: actions\/upload-artifact@[0-9a-f]{40}.*\n\s+with:\n\s+name: (\S+)/)?.[1];
    const download = job('push').match(/uses: actions\/download-artifact@[0-9a-f]{40}.*\n\s+with:\n\s+name: (\S+)/)?.[1];

    expect(upload).toBe('phonehome-change');
    expect(download).toBe(upload);
    expect(job('push')).toContain('needs: [check, prepare]');
    expect(jobNames(remediate).filter((name) => job(name).includes('ci/commit-change.sh'))).toEqual(['push']);
    expect(remediate).not.toContain('git push --set-upstream');
    // Whatever comes after the push waits for it, not for `prepare` alone.
    expect(job('deploy')).toContain("needs.push.result == 'success'");
    expect(job('deploy')).toMatch(/needs: \[[^\]]*\bpush\b[^\]]*\]/);
    expect(job('pull_request')).toMatch(/needs: \[[^\]]*\bpush\b[^\]]*\]/);
});

test('the push job accepts only the files a remediation commits', () => {
    const script = job('push').match(/- name: Apply the changed files\n(?:.*\n)*? {8}run: \|\n((?: {10}.*\n)+)/)?.[1].replace(/^ {10}/gm, '') ?? '';

    expect(script).not.toBe('');

    const apply = (files: string[]) => {
        const temp = mkdtempSync(join(tmpdir(), 'phv-apply-'));
        const stage = join(temp, 'phonehome-change');
        const site = join(temp, 'site');
        const outputs = join(temp, 'outputs');
        for (const file of files) {
            const target = join(stage, file);
            spawnSync('mkdir', ['-p', join(target, '..')]);
            writeFileSync(target, `new ${file}`);
        }
        spawnSync('mkdir', ['-p', site]);
        writeFileSync(outputs, '');
        const run = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], { cwd: site, env: { PATH: process.env.PATH ?? '', RUNNER_TEMP: temp, GITHUB_OUTPUT: outputs }, encoding: 'utf8' });

        return { status: run.status, stdout: run.stdout, outputs: readFileSync(outputs, 'utf8'), site };
    };

    const good = apply(['composer.json', 'composer.lock', 'config/project/project.yaml']);
    expect(good.status, good.stdout).toBe(0);
    expect(good.outputs).toBe('project_config_files=config/project/project.yaml\n');
    expect(readFileSync(join(good.site, 'composer.lock'), 'utf8')).toBe('new composer.lock');
    expect(readFileSync(join(good.site, 'config/project/project.yaml'), 'utf8')).toBe('new config/project/project.yaml');

    for (const extra of ['.github/workflows/deploy.yml', 'config/general.php', 'config/project/../../web/index.php', 'config/project/../../x.yaml', 'vendor/autoload.php']) {
        const bad = apply(['composer.json', 'composer.lock', extra]);
        expect(bad.status, extra).toBe(1);
        expect(bad.stdout).toContain('::error::');
    }

    expect(apply(['composer.lock']).status).toBe(1);
});

test('the push job checks the content of the changed files before it commits, and the pull request takes what moved from it', () => {
    const steps = job('push').split(/\n {6}- /);
    const names = steps.map((step) => step.match(/^name: (.*)/)?.[1]);
    const content = names.indexOf('Check the content of the changed files');

    expect(content).toBe(names.indexOf('Apply the changed files') + 1);
    expect(content).toBe(names.indexOf('Push the branch') - 1);
    expect(steps[content]).toContain('id: content');
    expect(steps[content]).toContain('PACKAGE_HOSTS: ${{ inputs.package_hosts }}');
    expect(steps[content]).toContain('PROJECT_CONFIG_FILES: ${{ steps.apply.outputs.project_config_files }}');
    expect(steps[content]).toContain('php "$GITHUB_WORKSPACE/.phonehome-runner/tools/site-verification/ci/check-change.php"');
    // Run with no shell options that would let it fail quietly; a failure stops the job before the push.
    expect(steps[content]).not.toContain('continue-on-error');
    expect(job('push')).toContain('moved: ${{ steps.content.outputs.moved }}');
    expect(job('push')).toContain('count: ${{ steps.content.outputs.count }}');

    expect(job('pull_request')).toContain('MOVED: ${{ needs.push.outputs.moved }}');
    expect(job('pull_request')).toContain('COUNT: ${{ needs.push.outputs.count }}');
    expect(remediate).not.toContain('needs.prepare.outputs.moved');
    expect(remediate).not.toContain('needs.prepare.outputs.count');
    expect(remediate).toMatch(/\n {6}package_hosts:\n(?: {8}.*\n)*? {8}default: 'api\.github\.com github\.com codeload\.github\.com repo\.packagist\.org packagist\.org'\n/);
});

test('a dispatch is refused unless the branch names its own patch and site', () => {
    const script = job('check').match(/- name: Check the dispatch names its own branch and an environment\n(?:.*\n)*? {8}run: \|\n((?: {10}.*\n)+)/)?.[1].replace(/^ {10}/gm, '') ?? '';

    expect(script).not.toBe('');
    // The first thing the first job does.
    expect(job('check').indexOf('Check the dispatch names its own branch')).toBeLessThan(job('check').indexOf('uses: actions/checkout'));

    const check = (env: Record<string, string>) => spawnSync('bash', ['-c', script], { env: { PATH: process.env.PATH ?? '', ENVIRONMENT: 'staging', SITE_ID: '', ...env }, encoding: 'utf8' });

    for (const ok of [
        { BRANCH: 'security/patch-12-site-34', PATCH_ID: '12', SITE_ID: '34' },
        { BRANCH: 'security/patch-12-site-34', PATCH_ID: '12', SITE_ID: '' },
    ]) {
        expect(check(ok).status, JSON.stringify(ok)).toBe(0);
    }

    for (const bad of [
        { BRANCH: 'main', PATCH_ID: '12' },
        { BRANCH: 'security/patch-12-site-34-extra', PATCH_ID: '12' },
        { BRANCH: 'x/security/patch-12-site-34', PATCH_ID: '12' },
        { BRANCH: 'security/patch-12-site-', PATCH_ID: '12' },
        { BRANCH: 'security/patch-1a-site-34', PATCH_ID: '1a' },
        { BRANCH: 'security/patch-12-site-34\nmain', PATCH_ID: '12' },
        { BRANCH: 'security/patch-13-site-34', PATCH_ID: '12', SITE_ID: '34' },
        { BRANCH: 'security/patch-12-site-35', PATCH_ID: '12', SITE_ID: '34' },
        { BRANCH: 'security/patch-12-site-34', PATCH_ID: '12', SITE_ID: '34', ENVIRONMENT: '' },
    ]) {
        const result = check(bad);
        expect(result.status, JSON.stringify(bad)).toBe(1);
        expect(result.stdout).toContain('::error::');
    }
});

test('every job that obtains a site token runs in the caller\'s environment', () => {
    for (const workflow of [remediate, verification]) {
        const input = workflow.match(/\n {6}environment:\n((?: {8}.*\n)+)/)?.[1] ?? '';
        expect(input).toContain('required: true');
        expect(input).toContain('type: string');
    }

    const requesting = jobNames(remediate).filter((name) => job(name).includes('site-token.sh'));
    expect(requesting).toEqual(['pull_request']);
    for (const name of requesting) {
        expect(job(name)).toContain('\n    environment: ${{ inputs.environment }}\n');
    }

    expect(verificationJob()).toContain('site-token.sh');
    expect(verificationJob()).toContain('\n    environment: ${{ inputs.environment }}\n');

    // The nested verification runs its job in the same environment, which the calling job cannot
    // declare itself because it calls a reusable workflow.
    for (const name of ['baseline', 'verify']) {
        expect(job(name)).toContain('      environment: ${{ inputs.environment }}\n');
    }
});

test('the exchange still names the origin, so Phone Home can fall back on it while sites move over', () => {
    expect(verificationJob()).toContain('PHV_ORIGIN: ${{ inputs.origin }}');
    expect(job('pull_request')).toContain('PHV_ORIGIN: ${{ inputs.verify_origin }}');
});

test('the example callers write their origins and environment in, and ignore the ones a dispatch sends', () => {
    const read = (name: string) => readFileSync(new URL(`../../examples/${name}`, import.meta.url).pathname, 'utf8');
    const remediateExample = read('remediate.yml');
    const verifyExample = read('verify-on-deploy.yml');

    // Still declared, because Phone Home sends them and GitHub refuses an undeclared input.
    for (const name of ['verify_origin', 'dashboard_origin']) {
        expect(remediateExample).toMatch(new RegExp(`\\n {6}${name}: \\{ required: false, type: string, default: '' \\}\\n`));
        expect(remediateExample).not.toContain(`inputs.${name}`);
    }

    expect(remediateExample).toContain('      verify_origin: https://STAGING_ORIGIN_TO_FILL_IN\n');
    expect(remediateExample).toContain('      dashboard_origin: https://PHONE_HOME_ORIGIN_TO_FILL_IN\n');
    expect(remediateExample).toContain('      environment: staging\n');

    expect(verifyExample.match(/\n {6}origin: https:\/\/STAGING_ORIGIN_TO_FILL_IN\n/g)).toHaveLength(2);
    expect(verifyExample.match(/\n {6}dashboard_origin: https:\/\/PHONE_HOME_ORIGIN_TO_FILL_IN\n/g)).toHaveLength(2);
    expect(verifyExample.match(/\n {6}environment: staging\n/g)).toHaveLength(2);

    // With an origin, both callers share one concurrency group per environment. Without one, a
    // remediation's group is its patch's, so dispatches for different patches cannot cancel each
    // other's pending runs.
    expect(remediateExample).toContain(
        "group: ${{ 'https://STAGING_ORIGIN_TO_FILL_IN' != '' && format('verify-{0}', 'https://STAGING_ORIGIN_TO_FILL_IN') || format('remediate-{0}', inputs.patch_id) }}",
    );
    expect(verifyExample).toContain('group: verify-https://STAGING_ORIGIN_TO_FILL_IN');
});

/** The `run: |` script of the named step in a job's text, unindented. */
function stepScript(text: string, name: string): string {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    return text.match(new RegExp(`- name: ${escaped}\\n(?:.*\\n)*? {8}run: \\|\\n((?: {10}.*\\n|\\n)+)`))?.[1].replace(/^ {10}/gm, '') ?? '';
}

/**
 * A stand-in for ci/site-token.sh that counts its calls and answers what it is told, so a step's
 * own script can be run outside a job.
 */
function fakeSiteToken(dir: string, answer: string | null): string {
    const calls = join(dir, 'site-token-calls');
    spawnSync('mkdir', ['-p', dir]);
    writeFileSync(join(dir, 'site-token.sh'), answer === null
        ? `echo "$*" >> '${calls}'\nexit 1\n`
        : `echo "$*" >> '${calls}'\nprintf '%s' '${answer}'\n`);

    return calls;
}

test('each job that obtains a token does a single exchange, because Phone Home accepts each identity token once', () => {
    // A second exchange in one job would present the same GitHub identity token twice, and Phone
    // Home refuses the second. One `--json` call yields the site token and the run token together.
    const exchanges = (text: string) => code(text).match(/site-token\.sh/g)?.length ?? 0;

    const requesting = jobNames(remediate).filter((name) => exchanges(job(name)) > 0);
    expect(requesting).toEqual(['pull_request']);
    for (const name of requesting) {
        expect(exchanges(job(name)), name).toBe(1);
        expect(code(job(name))).toContain('site-token.sh --json');
    }
    expect(exchanges(verificationJob())).toBe(1);
    expect(code(verificationJob())).toContain('site-token.sh --json');
});

test('the verification job masks and publishes both tokens from its one exchange', () => {
    const script = stepScript(verificationJob(), 'Obtain the site token');
    expect(script).not.toBe('');

    const obtain = (answer: string) => {
        const temp = mkdtempSync(join(tmpdir(), 'phv-token-'));
        const calls = fakeSiteToken(join(temp, 'ci'), answer);
        const env = join(temp, 'env');
        writeFileSync(env, '');
        const run = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], { cwd: temp, env: { PATH: process.env.PATH ?? '', GITHUB_ENV: env }, encoding: 'utf8' });

        return { status: run.status, stdout: run.stdout, stderr: run.stderr, env: readFileSync(env, 'utf8'), calls: readFileSync(calls, 'utf8') };
    };

    const both = obtain(JSON.stringify({ token: 'site-token', run_token: 'run-token', run_token_expires_at: '2026-12-01T12:00:00Z', site: { id: 3, url: 'https://staging.example/' } }));
    expect(both.status, both.stderr).toBe(0);
    expect(both.calls).toBe('--json\n');
    expect(both.stdout).toContain('::add-mask::site-token');
    expect(both.stdout).toContain('::add-mask::run-token');
    expect(envBlocks(both.env)).toEqual({ PHV_TOKEN: 'site-token', PHV_RUN_TOKEN: 'run-token', PHV_SITE_URL: 'https://staging.example/' });

    // Each block has its own delimiter, and none is a fixed word a value could contain.
    const delimiters = [...both.env.matchAll(/^[A-Z_]+<<(\S+)$/gm)].map((match) => match[1]);
    expect(delimiters).toHaveLength(3);
    expect(new Set(delimiters).size).toBe(3);
    for (const delimiter of delimiters) {
        expect(delimiter).toMatch(/^PHV_[0-9a-f]{32}$/);
    }
    expect(both.env).not.toContain('PHV_EOF');

    // A caller's own secret makes no exchange, so there is no run token and no named site to
    // publish, and the runner falls back to the site token.
    const siteOnly = obtain(JSON.stringify({ token: 'site-token' }));
    expect(siteOnly.status, siteOnly.stderr).toBe(0);
    expect(envBlocks(siteOnly.env)).toEqual({ PHV_TOKEN: 'site-token' });

    // A value that is not plainly a token never reaches GITHUB_ENV.
    for (const answer of [
        { token: 'site-token\nPHV_ORIGIN=https://elsewhere.example' },
        { token: 'site token' },
        { token: 'site-token', run_token: 'run-token\nX=1' },
        { token: 'site-token', cloudflare_access: { client_id: 'id', client_secret: 'se\ncret' } },
        { token: 42 },
    ]) {
        const refused = obtain(JSON.stringify(answer));
        expect(refused.status, JSON.stringify(answer)).not.toBe(0);
        expect(refused.stdout).toContain('::error::');
        expect(refused.env).not.toContain('X=1');
        expect(refused.env).not.toContain('elsewhere');
    }
    const badSite = obtain(JSON.stringify({ token: 'site-token', site: { url: 'https://staging.example\nPHV_X=1' } }));
    expect(badSite.status).not.toBe(0);
    expect(badSite.env).not.toContain('PHV_SITE_URL');
});

test.describe('the basic-auth credentials Phone Home hands a verification run', () => {
    const script = stepScript(verificationJob(), 'Obtain the site token');

    /** Runs the step against an answer, read from a file so a value may hold any character. */
    const obtain = (answer: unknown) => {
        const temp = mkdtempSync(join(tmpdir(), 'phv-basic-'));
        spawnSync('mkdir', ['-p', join(temp, 'ci')]);
        writeFileSync(join(temp, 'answer.json'), JSON.stringify(answer));
        writeFileSync(join(temp, 'ci', 'site-token.sh'), `cat '${join(temp, 'answer.json')}'\n`);
        const env = join(temp, 'env');
        writeFileSync(env, '');
        const run = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], { cwd: temp, env: { PATH: process.env.PATH ?? '', GITHUB_ENV: env }, encoding: 'utf8' });

        return { status: run.status, stdout: run.stdout, stderr: run.stderr, env: readFileSync(env, 'utf8') };
    };

    /** What a line of output says once the runner has applied its masks. */
    const masked = (stdout: string) => {
        const masks = [...stdout.matchAll(/^::add-mask::(.*)$/gm)]
            .map((match) => match[1].replace(/%0D/g, '\r').replace(/%0A/g, '\n').replace(/%25/g, '%'))
            .sort((a, b) => b.length - a.length);

        return stdout.split('\n').filter((line) => !line.startsWith('::add-mask::')).map((line) => masks.reduce((text, mask) => text.split(mask).join('***'), line)).join('\n');
    };

    const site = { token: 'site-token', run_token: 'run-token', site: { url: 'https://staging.example/' } };

    test('are masked and published when Phone Home holds both', () => {
        // A password may hold any printable character, including the ones the runner unescapes in
        // a workflow command, so each is escaped before it is masked.
        const password = `p@ss "w0rd" %0A %25 \`$(x)\` ';|&<>`;
        const result = obtain({ ...site, basic_auth: { username: 'staging-user', password } });
        expect(result.status, result.stderr).toBe(0);

        const masks = [...result.stdout.matchAll(/^::add-mask::(.*)$/gm)].map((match) => match[1]);
        expect(masks).toContain('staging-user');
        expect(masks).toContain(password.replace(/%/g, '%25'));
        expect(masks).toContain(Buffer.from(`staging-user:${password}`).toString('base64'));
        // Masked before anything else is printed.
        expect(result.stdout.indexOf('::add-mask::staging-user')).toBe(0);

        const blocks = envBlocks(result.env);
        expect(blocks.PHV_BASIC_AUTH_USER).toBe('staging-user');
        expect(blocks.PHV_BASIC_AUTH_PASS).toBe(password);
        expect(blocks.PHV_TOKEN).toBe('site-token');
        const delimiters = [...result.env.matchAll(/^[A-Z_]+<<(\S+)$/gm)].map((match) => match[1]);
        expect(new Set(delimiters).size).toBe(delimiters.length);

        expect(result.stdout).toContain('Phone Home handed this run the basic-auth credentials the site holds.');
        const shown = masked(result.stdout);
        expect(shown).not.toContain('staging-user');
        expect(shown).not.toContain(password);
    });

    test('are not published when Phone Home holds none', () => {
        for (const answer of [site, { ...site, basic_auth: null }, { ...site, basic_auth: {} }, { ...site, basic_auth: { username: '', password: '' } }]) {
            const result = obtain(answer);
            expect(result.status, result.stderr).toBe(0);
            expect(result.env).not.toContain('PHV_BASIC_AUTH');
            expect(result.stdout).not.toContain('basic-auth');
        }
    });

    test('are not published when Phone Home holds only one of the pair, though what it sent is still masked', () => {
        for (const basic_auth of [{ username: 'staging-user' }, { password: 'secret-pass' }, { username: 'staging-user', password: '' }, { username: '', password: 'secret-pass' }, { username: 'staging-user', password: 42 }]) {
            const result = obtain({ ...site, basic_auth });
            expect(result.status, result.stderr).toBe(0);
            expect(result.env).not.toContain('PHV_BASIC_AUTH');
            expect(result.stdout).not.toContain('handed this run the basic-auth');
            const sent = Object.values(basic_auth).find((value) => typeof value === 'string' && value !== '') as string;
            expect(result.stdout).toContain(`::add-mask::${sent}`);
        }
    });

    test('stop the run, without printing them, when a value spans lines, holds a NUL or is too long', () => {
        for (const [field, basic_auth] of [
            ['password', { username: 'staging-user', password: 'secret\nPHV_ORIGIN=https://elsewhere.example' }],
            ['password', { username: 'staging-user', password: 'secret\rq7Zk' }],
            ['username', { username: 'stg\nuX9w', password: 'secret-pass' }],
            ['password', { username: 'staging-user', password: 'secret\u0000q7Zk' }],
            ['password', { username: 'staging-user', password: 'x'.repeat(1025) }],
        ] as const) {
            const result = obtain({ ...site, basic_auth });
            expect(result.status, JSON.stringify(basic_auth)).not.toBe(0);
            expect(result.stdout).toContain(`::error::Phone Home answered with a basic-auth ${field} `);
            expect(result.env).not.toContain('PHV_BASIC_AUTH');
            expect(result.env).not.toContain('elsewhere');
            // Every part of the refused value was masked, and none of it is printed elsewhere.
            const shown = masked(result.stdout);
            for (const part of `${basic_auth.username}\n${basic_auth.password}`.split(/[\r\n\u0000]/)) {
                expect(shown).not.toContain(part);
            }
        }
    });

    test('lose to the repository\'s own secrets, which the runner step reads first', () => {
        const runner = code(verificationJob());
        expect(runner).toContain('PHV_BASIC_AUTH_USER: ${{ secrets.basic_auth_user || env.PHV_BASIC_AUTH_USER }}');
        expect(runner).toContain('PHV_BASIC_AUTH_PASS: ${{ secrets.basic_auth_password || env.PHV_BASIC_AUTH_PASS }}');
        expect(runner).not.toMatch(/PHV_BASIC_AUTH_(?:USER|PASS): \$\{\{ secrets\.basic_auth_[a-z]+ \}\}/);
    });

    test('reach a remediation through the nested verification, which both halves call with the secrets', () => {
        for (const half of ['baseline', 'verify']) {
            expect(job(half)).toContain('uses: ./.github/workflows/site-verification.yml');
            expect(job(half)).toContain('basic_auth_user: ${{ secrets.basic_auth_user }}');
            expect(job(half)).toContain('basic_auth_password: ${{ secrets.basic_auth_password }}');
        }
    });
});

/** The variables a step wrote to GITHUB_ENV in heredoc form, by name. */
function envBlocks(text: string): Record<string, string> {
    return Object.fromEntries([...text.matchAll(/^([A-Z_]+)<<(\S+)\n([\s\S]*?)\n\2\n/gm)].map((match) => [match[1], match[3]]));
}

test('the pull request job sends Phone Home the run token, or the site token only when there is none', () => {
    const pullRequest = job('pull_request');
    const script = stepScript(pullRequest, 'Obtain the run token');
    expect(script).not.toBe('');

    // Every request this job makes goes to Phone Home, and each one carries the one token chosen here.
    const sends = [...code(pullRequest).matchAll(/X-Auth-Token: \$\{([A-Z_]+)\}/g)].map((match) => match[1]);
    expect(sends).toHaveLength(2);
    expect(new Set(sends)).toEqual(new Set(['PHV_DASHBOARD_TOKEN']));
    expect(code(pullRequest)).not.toContain('PHONEHOME_TOKEN');

    const obtain = (answer: string | null) => {
        const temp = mkdtempSync(join(tmpdir(), 'phv-token-'));
        const calls = fakeSiteToken(join(temp, 'runner/tools/site-verification/ci'), answer);
        const env = join(temp, 'env');
        writeFileSync(env, '');
        const run = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], { cwd: temp, env: { PATH: process.env.PATH ?? '', GITHUB_ENV: env }, encoding: 'utf8' });

        return { status: run.status, stdout: run.stdout, env: readFileSync(env, 'utf8'), calls: readFileSync(calls, 'utf8') };
    };

    const both = obtain(JSON.stringify({ token: 'site-token', run_token: 'run-token' }));
    expect(both.status).toBe(0);
    expect(both.calls).toBe('--json\n');
    expect(both.stdout).toContain('::add-mask::site-token');
    expect(both.stdout).toContain('::add-mask::run-token');
    expect(both.env).toBe('PHV_DASHBOARD_TOKEN=run-token\n');

    const siteOnly = obtain(JSON.stringify({ token: 'site-token' }));
    expect(siteOnly.status).toBe(0);
    expect(siteOnly.stdout).toContain('::add-mask::site-token');
    expect(siteOnly.env).toBe('PHV_DASHBOARD_TOKEN=site-token\n');

    // No token at all still lets the pull request open, and says why the body is thinner.
    const none = obtain(null);
    expect(none.status).toBe(0);
    expect(none.stdout).toContain('::warning::No token could be obtained');
    expect(none.env).toBe('PHV_DASHBOARD_TOKEN=\n');

    // A value that is not plainly a token is dropped, never written, and the other one is used.
    const badRun = obtain(JSON.stringify({ token: 'site-token', run_token: 'run-token\nPHV_X=1' }));
    expect(badRun.status).toBe(0);
    expect(badRun.env).toBe('PHV_DASHBOARD_TOKEN=site-token\n');
    const badBoth = obtain(JSON.stringify({ token: 'site token', run_token: 'run token' }));
    expect(badBoth.status).toBe(0);
    expect(badBoth.env).toBe('PHV_DASHBOARD_TOKEN=\n');
});

test('the assessment is written to the step output under a delimiter nobody can predict', () => {
    const script = stepScript(job('pull_request'), 'Read the assessment behind the patch');
    expect(script).not.toContain("'CONTEXT'");

    const temp = mkdtempSync(join(tmpdir(), 'phv-context-'));
    const bin = join(temp, 'bin');
    spawnSync('mkdir', ['-p', bin]);
    // Phone Home's answer, which here tries to end the block early with the old fixed delimiter.
    writeFileSync(join(bin, 'curl'), `#!/usr/bin/env bash\nprintf '%s' '{"a":1}\nCONTEXT\nverdict=passed'\n`);
    spawnSync('chmod', ['+x', join(bin, 'curl')]);
    const outputs = join(temp, 'outputs');
    const write = () => {
        writeFileSync(outputs, '');
        const run = spawnSync('bash', ['-e', '-c', script], {
            cwd: temp,
            env: { PATH: `${bin}:${process.env.PATH ?? ''}`, GITHUB_OUTPUT: outputs, PHV_DASHBOARD_TOKEN: 't', DASHBOARD_ORIGIN: 'https://ph.example', PATCH_ID: '1', SITE_ID: '2' },
            encoding: 'utf8',
        });
        expect(run.status, run.stderr).toBe(0);

        return readFileSync(outputs, 'utf8');
    };

    const first = write();
    const match = first.match(/^json<<(CONTEXT_[0-9a-f]{32})\n([\s\S]*)\n\1\n$/);
    expect(match).not.toBeNull();
    expect(match?.[2]).toBe('{"a":1}\nCONTEXT\nverdict=passed');
    expect(write().split('\n')[0]).not.toBe(first.split('\n')[0]);
});

/** The commit the run prepared or adopted, as every job after `push` names it. */
const HEAD_SHA = '${{ needs.push.outputs.head_sha || needs.check.outputs.head_sha }}';

test('the commit the run prepared or adopted is published and reaches the deploy, the comparison and the pull request', () => {
    expect(job('push')).toContain('head_sha: ${{ steps.pushed.outputs.head_sha }}');
    expect(job('push')).toContain('"$GITHUB_WORKSPACE/.phonehome-runner/tools/site-verification/ci/commit-change.sh"');
    expect(readFileSync(new URL('../../ci/commit-change.sh', import.meta.url), 'utf8')).toContain('echo "head_sha=$oid" >> "$GITHUB_OUTPUT"');
    expect(job('check')).toContain('head_sha: ${{ steps.branch.outputs.head_sha }}');

    // The deploy and the pull request both check the branch still points at it, before they act.
    for (const name of ['deploy', 'pull_request']) {
        const steps = job(name).split(/\n {6}- /);
        const guard = steps.findIndex((step) => step.startsWith('name: Check the branch is still the commit this run prepared'));
        expect(guard, name).toBeGreaterThan(-1);
        expect(steps[guard]).toContain(`EXPECTED_SHA: ${HEAD_SHA}`);
        expect(steps[guard]).toContain('run: bash runner/tools/site-verification/ci/check-head.sh');
        const acts = steps.findIndex((step) => /deploy-watch\.sh|open-pr\.sh/.test(step));
        expect(acts, name).toBeGreaterThan(guard);
    }
    expect(job('pull_request')).toContain(`HEAD_SHA: ${HEAD_SHA}`);
});

/**
 * A site repository with a remote, standing in for the one the `check` job runs in, so the job's
 * own branch step can be run against real git: the base on `main`, and whatever the test pushes to
 * the remediation branch.
 */
function siteRepository() {
    const root = mkdtempSync(join(tmpdir(), 'phv-adopt-'));
    const origin = join(root, 'origin.git');
    const work = join(root, 'work');
    const git = (cwd: string, ...args: string[]) => {
        const run = spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' });
        if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);

        return run.stdout.trim();
    };
    git(root, 'init', '-q', '--bare', origin);
    git(root, 'clone', '-q', origin, work);
    writeFileSync(join(work, 'composer.json'), '{}\n');
    writeFileSync(join(work, 'composer.lock'), '{"v":1}\n');
    git(work, 'add', '.');
    git(work, 'commit', '-q', '-m', 'Base');
    git(work, 'push', '-q', 'origin', 'HEAD:main');

    return { root, origin, work, git };
}

const BRANCH = 'security/patch-7-site-3';
const MESSAGE = 'Security: craftcms/cms to 5.8.15 (Phone Home patch 7)';

/** Pushes the remediation branch built by `build` from the base, the way a run or a writer might. */
function pushBranch(repo: ReturnType<typeof siteRepository>, build: (commit: (files: Record<string, string>, message?: string) => void) => void) {
    repo.git(repo.work, 'checkout', '-q', '-B', BRANCH, 'origin/main');
    build((files, message = MESSAGE) => {
        for (const [file, content] of Object.entries(files)) {
            spawnSync('mkdir', ['-p', join(repo.work, file, '..')]);
            writeFileSync(join(repo.work, file), content);
        }
        repo.git(repo.work, 'add', '-A');
        repo.git(repo.work, 'commit', '-q', '-m', message);
    });
    repo.git(repo.work, 'push', '-q', '-f', 'origin', `${BRANCH}:${BRANCH}`);
    repo.git(repo.work, 'checkout', '-q', '--detach', 'origin/main');

    return repo.git(repo.work, 'rev-parse', BRANCH);
}

/** A stand-in `gh` that reports how many open and closed pull requests the branch has. */
function prCounts(dir: string, open: number, closed: number): string {
    const bin = join(dir, 'gh-bin');
    spawnSync('mkdir', ['-p', bin]);
    writeFileSync(join(bin, 'gh'), `#!/usr/bin/env bash
case "$*" in
  *"--state open"*) echo ${open} ;;
  *"--state closed"*) echo ${closed} ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });

    return bin;
}

/** Runs the `check` job's branch step in the stand-in repository. */
function runBranchStep(repo: ReturnType<typeof siteRepository>, options: { open?: number; closed?: number; attempt?: string; workingDirectory?: string } = {}) {
    const script = stepScript(job('check'), 'Check whether this branch and its pull request already exist');
    expect(script).not.toBe('');
    // The runner, where the step expects it.
    spawnSync('mkdir', ['-p', join(repo.work, 'runner/tools/site-verification')]);
    spawnSync('rm', ['-rf', join(repo.work, 'runner/tools/site-verification/ci')]);
    spawnSync('ln', ['-s', new URL('../../ci', import.meta.url).pathname, join(repo.work, 'runner/tools/site-verification/ci')]);
    const outputs = join(repo.root, 'outputs');
    writeFileSync(outputs, '');
    const run = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
        cwd: repo.work,
        env: {
            PATH: `${prCounts(repo.root, options.open ?? 0, options.closed ?? 0)}:${process.env.PATH ?? ''}`,
            HOME: repo.root,
            GIT_CONFIG_NOSYSTEM: '1',
            GITHUB_OUTPUT: outputs,
            BRANCH, BASE: 'main', RUN_ATTEMPT: options.attempt ?? '1',
            WORKING_DIRECTORY: options.workingDirectory ?? '.',
            PACKAGE: 'craftcms/cms', VERSION: '5.8.15', PATCH_ID: '7',
        },
        encoding: 'utf8',
    });
    const remote = spawnSync('git', ['ls-remote', '--heads', repo.origin, `refs/heads/${BRANCH}`], { encoding: 'utf8' }).stdout.trim();

    return {
        status: run.status,
        stdout: run.stdout,
        stderr: run.stderr,
        outputs: Object.fromEntries(readFileSync(outputs, 'utf8').trim().split('\n').filter(Boolean).map((line) => line.split('=', 2) as [string, string])),
        branchKept: remote !== '',
    };
}

test.describe('adopting an existing remediation branch', () => {
    test('a branch that is exactly what the push job makes is adopted at its head', () => {
        const repo = siteRepository();
        const head = pushBranch(repo, (commit) => commit({ 'composer.lock': '{"v":2}\n', 'config/project/project.yaml': 'a: 1\n' }));

        const result = runBranchStep(repo);

        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(result.outputs).toEqual({ has_pr: '0', existing: '1', head_sha: head });
        expect(result.branchKept).toBe(true);
    });

    test('the same holds inside a working directory', () => {
        const repo = siteRepository();
        const head = pushBranch(repo, (commit) => commit({ 'src/composer.lock': '{"v":2}\n', 'src/composer.json': '{"a":1}\n', 'src/config/project/x/y.yml': 'b: 2\n' }));

        expect(runBranchStep(repo, { workingDirectory: './src/' }).outputs).toEqual({ has_pr: '0', existing: '1', head_sha: head });
    });

    for (const [name, build] of [
        ['two commits', (commit: (files: Record<string, string>, message?: string) => void) => {
            commit({ 'composer.lock': '{"v":2}\n' });
            commit({ 'composer.lock': '{"v":3}\n' });
        }],
        ['a commit touching another file', (commit: (files: Record<string, string>, message?: string) => void) => commit({ 'composer.lock': '{"v":2}\n', 'web/index.php': '<?php\n' })],
        ['a commit with the wrong message', (commit: (files: Record<string, string>, message?: string) => void) => commit({ 'composer.lock': '{"v":2}\n' }, 'Security: craftcms/cms to 5.8.16 (Phone Home patch 7)')],
        ['a commit outside the working directory', (commit: (files: Record<string, string>, message?: string) => void) => commit({ 'composer.lock': '{"v":2}\n' })],
    ] as const) {
        test(`${name} is refused, deleted and prepared afresh`, () => {
            const repo = siteRepository();
            pushBranch(repo, build);

            const result = runBranchStep(repo, name.includes('working directory') ? { workingDirectory: 'src' } : {});

            expect(result.status, result.stdout + result.stderr).toBe(0);
            expect(result.stdout).toContain('::warning::');
            expect(result.outputs).toEqual({ has_pr: '0', existing: '0', head_sha: '' });
            expect(result.branchKept).toBe(false);
        });
    }

    test('a branch not based on the base branch is refused', () => {
        const repo = siteRepository();
        // One commit, with the right files and message, on top of history the base does not have.
        repo.git(repo.work, 'checkout', '-q', '--orphan', 'elsewhere');
        writeFileSync(join(repo.work, 'composer.json'), '{}\n');
        repo.git(repo.work, 'add', '-A');
        repo.git(repo.work, 'commit', '-q', '-m', 'Unrelated');
        repo.git(repo.work, 'checkout', '-q', '-B', BRANCH);
        writeFileSync(join(repo.work, 'composer.lock'), '{"v":2}\n');
        repo.git(repo.work, 'add', '-A');
        repo.git(repo.work, 'commit', '-q', '-m', MESSAGE);
        repo.git(repo.work, 'push', '-q', '-f', 'origin', `${BRANCH}:${BRANCH}`);
        repo.git(repo.work, 'checkout', '-q', '--detach', 'origin/main');

        const result = runBranchStep(repo);

        expect(result.stdout).toContain('not based on the base branch');
        expect(result.outputs.existing).toBe('0');
        expect(result.branchKept).toBe(false);
    });

    test('a re-run with a pull request open stops, rather than updating it, when the branch was changed', () => {
        const repo = siteRepository();
        pushBranch(repo, (commit) => {
            commit({ 'composer.lock': '{"v":2}\n' });
            commit({ 'web/index.php': '<?php\n' }, 'Tidy up');
        });

        const result = runBranchStep(repo, { open: 1, attempt: '2' });

        expect(result.status).toBe(1);
        expect(result.stdout).toContain('::error::');
        expect(result.stdout).toContain('changed outside Phone Home');
        // Nothing is published that would let a later job update the pull request, and the branch
        // is left for a person to look at.
        expect(result.outputs.has_pr).toBeUndefined();
        expect(result.branchKept).toBe(true);
    });

    test('a re-run with a pull request open adopts an unchanged branch and redoes the verification', () => {
        const repo = siteRepository();
        const head = pushBranch(repo, (commit) => commit({ 'composer.lock': '{"v":2}\n' }));

        expect(runBranchStep(repo, { open: 1, attempt: '2' }).outputs).toEqual({ has_pr: '0', existing: '1', head_sha: head });
    });

    test('a new dispatch with a pull request open leaves it alone, as before', () => {
        const repo = siteRepository();
        pushBranch(repo, (commit) => {
            commit({ 'composer.lock': '{"v":2}\n' });
            // A person committing project config after applying the update locally, as the caution asks.
            commit({ 'config/project/project.yaml': 'a: 1\n' }, 'Apply locally');
        });

        const result = runBranchStep(repo, { open: 1, attempt: '1' });

        expect(result.status).toBe(0);
        expect(result.outputs.has_pr).toBe('1');
        expect(result.branchKept).toBe(true);
    });

    test('a branch whose pull request was merged or closed is still deleted and prepared afresh', () => {
        const repo = siteRepository();
        pushBranch(repo, (commit) => commit({ 'composer.lock': '{"v":2}\n' }));

        const result = runBranchStep(repo, { closed: 1 });

        expect(result.outputs).toEqual({ has_pr: '0', existing: '0', head_sha: '' });
        expect(result.branchKept).toBe(false);
    });
});

test('the example remediation caller writes its deploy workflow literally rather than taking it from the dispatch', () => {
    const example = readFileSync(new URL('../../examples/remediate.yml', import.meta.url).pathname, 'utf8');

    // Still declared, because Phone Home sends it and GitHub refuses an undeclared input.
    expect(example).toContain("deploy_workflow: { required: false, type: string, default: '' }");
    expect(example).not.toContain('inputs.deploy_workflow');
    expect(example).toMatch(/^      deploy_workflow: [\w.-]+\.ya?ml$/m);
});
