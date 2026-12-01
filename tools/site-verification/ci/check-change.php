<?php
/**
 * Validates the content of the files the `prepare` job of .github/workflows/remediate.yml hands
 * over, before the `push` job commits them.
 *
 * Called by the `push` job from the directory that holds the site's composer.json and
 * composer.lock, after the handed-over files have been copied over the checkout of the base branch.
 * Each file is compared with its version in BASE_REF. Nothing here runs Composer or any of the
 * site's code: the files are read as data, and git is used only to read the base versions.
 *
 *   PACKAGE               The Composer package this dispatch moves, e.g. craftcms/cms.
 *   VERSION               The version it must end at.
 *   PACKAGE_HOSTS         The hosts a changed package in composer.lock may be downloaded from,
 *                         separated by spaces or commas. Only https URLs are accepted.
 *   PROJECT_CONFIG_FILES  The project config files handed over, separated by spaces.
 *   BASE_REF              The commit to compare with. Defaults to HEAD.
 *   GITHUB_OUTPUT         Where `moved` (one "name before -> after" per line) and `count` are
 *                         written, or stdout when it is not set.
 *
 * `php check-change.php --content-hash < composer.json` prints the content-hash alone.
 *
 * The rules:
 *
 *   composer.json   The only difference from the base may be the constraint for PACKAGE under
 *                   `require` or `require-dev`, whichever the base lists it in.
 *   composer.lock   Every package entry that is added or changed must download from https URLs on
 *                   PACKAGE_HOSTS. PACKAGE must end at VERSION. The content-hash must be the one
 *                   Composer computes for the new composer.json.
 *   project config  Each file must exist in the base, and the only lines that may differ are
 *                   `system.schemaVersion` and `plugins.<handle>.schemaVersion`.
 *
 * Every failure is written as a `::error::` line naming the rule and the file or package, and the
 * script exits 1 without writing any output. On success it writes what moved, recomputed from the
 * two lock files, and exits 0.
 */

declare(strict_types=1);

const DEFAULT_PACKAGE_HOSTS = 'api.github.com github.com codeload.github.com repo.packagist.org packagist.org';

/** @var list<string> */
$failures = [];

/**
 * Escapes a value for a workflow command, so text taken from the handed-over files cannot end the
 * line or start a command of its own.
 */
function command_safe(string $text): string
{
    $text = substr(preg_replace('/[^\x20-\x7E]/', '?', $text) ?? '', 0, 400);

    return str_replace(['%', "\r", "\n"], ['%25', '%0D', '%0A'], $text);
}

function fail(string $where, string $message): void
{
    global $failures;
    $failures[] = "Content check failed ({$where}): {$message}";
}

/** The file's text at BASE_REF, or null when it is not there. Read with git, never executed. */
function base_text(string $ref, string $file): ?string
{
    $process = proc_open(
        ['git', 'cat-file', 'blob', "{$ref}:./{$file}"],
        [1 => ['pipe', 'w'], 2 => ['pipe', 'w']],
        $pipes,
    );
    if (!is_resource($process)) {
        return null;
    }
    $out = stream_get_contents($pipes[1]);
    fclose($pipes[1]);
    fclose($pipes[2]);

    return proc_close($process) === 0 && $out !== false ? $out : null;
}

/** Decoded the way Composer decodes it (JsonFile::parseJson), or null when it is not a JSON object. */
function decode(string $text): ?array
{
    $data = json_decode($text, true);

    return is_array($data) ? $data : null;
}

/**
 * Composer's content-hash for a composer.json, as Locker::getContentHash computes it.
 *
 * `config.policy` joined the hashed keys in Composer 2.11; `$withPolicy = false` gives the hash an
 * earlier Composer writes. The two differ only for a composer.json that sets `config.policy`.
 */
function content_hash(array $content, bool $withPolicy = true): ?string
{
    $relevantKeys = [
        'name' => true,
        'version' => true,
        'require' => true,
        'require-dev' => true,
        'conflict' => true,
        'replace' => true,
        'provide' => true,
        'minimum-stability' => true,
        'prefer-stable' => true,
        'repositories' => true,
        'extra' => true,
    ];

    $relevantContent = array_intersect_key($content, $relevantKeys);
    if (isset($content['config']['platform'])) {
        $relevantContent['config']['platform'] = $content['config']['platform'];
    }
    if ($withPolicy && isset($content['config']['policy'])) {
        $relevantContent['config']['policy'] = $content['config']['policy'];
    }

    ksort($relevantContent);

    $json = json_encode($relevantContent, 0);

    return $json === false ? null : hash('md5', $json);
}

/** A version without a leading `v`, as the comparison treats one. */
function normalise_version(string $version): string
{
    return preg_replace('/^v(?=\d)/i', '', $version) ?? $version;
}

/** The host of an https URL on the default port, or null when the URL is anything else. */
function https_host(string $url): ?string
{
    if (!preg_match('~^https://([A-Za-z0-9.-]+)(?::443)?(?:[/?#][^\s\\\\]*)?$~D', $url, $match)) {
        return null;
    }

    return rtrim(strtolower($match[1]), '.');
}

/** Text from a lock file reduced to characters that are safe in the pull request body. */
function moved_safe(string $text): string
{
    return substr(preg_replace('/[^A-Za-z0-9._\/+@#~^-]/', '?', $text) ?? '', 0, 120);
}

/**
 * Every package entry in a lock file, packages and dev packages alike, with the section it is in.
 *
 * @return list<array{section: string, entry: array}>|null
 */
function lock_entries(array $lock): ?array
{
    $entries = [];
    foreach (['packages', 'packages-dev'] as $section) {
        if (!array_key_exists($section, $lock)) {
            continue;
        }
        if (!is_array($lock[$section]) || !array_is_list($lock[$section])) {
            return null;
        }
        foreach ($lock[$section] as $entry) {
            if (!is_array($entry) || !is_string($entry['name'] ?? null) || !is_string($entry['version'] ?? null)) {
                return null;
            }
            $entries[] = ['section' => $section, 'entry' => $entry];
        }
    }

    return $entries;
}

/** The URLs an entry downloads from: dist and source, and any mirrors either lists. */
function entry_urls(array $entry): array
{
    $urls = [];
    foreach (['dist', 'source'] as $kind) {
        if (!isset($entry[$kind])) {
            continue;
        }
        if (!is_array($entry[$kind])) {
            $urls[] = [$kind, ''];
            continue;
        }
        if (array_key_exists('url', $entry[$kind])) {
            $urls[] = [$kind, is_string($entry[$kind]['url']) ? $entry[$kind]['url'] : ''];
        }
        foreach (is_array($entry[$kind]['mirrors'] ?? null) ? $entry[$kind]['mirrors'] : [] as $mirror) {
            $urls[] = ["{$kind} mirror", is_array($mirror) && is_string($mirror['url'] ?? null) ? $mirror['url'] : ''];
        }
    }

    return $urls;
}

function check_composer_json(?string $baseText, ?string $newText, string $package): ?array
{
    if ($baseText === null) {
        fail('composer.json', 'the base branch has no composer.json to compare with.');
        return null;
    }
    $base = decode($baseText);
    $new = $newText === null ? null : decode($newText);
    if ($base === null || $new === null) {
        fail('composer.json', 'it is not a JSON object.');
        return null;
    }

    // The target's constraint is set back to the base's, and what remains must be identical, in
    // order and type.
    $restored = $new;
    foreach (['require', 'require-dev'] as $section) {
        if (is_array($base[$section] ?? null) && array_key_exists($package, $base[$section])) {
            if (!is_array($new[$section] ?? null) || !array_key_exists($package, $new[$section])) {
                fail('composer.json', "{$package} is no longer listed under \"{$section}\".");
                return null;
            }
            if (!is_string($new[$section][$package])) {
                fail('composer.json', "the constraint for {$package} under \"{$section}\" is not a string.");
                return null;
            }
            $restored[$section][$package] = $base[$section][$package];
            break;
        }
    }

    if ($restored !== $base) {
        $differs = [];
        foreach (array_unique([...array_keys($base), ...array_keys($restored)]) as $key) {
            if (($base[$key] ?? null) === ($restored[$key] ?? null) && array_key_exists($key, $base) === array_key_exists($key, $restored)) {
                continue;
            }
            if (in_array($key, ['require', 'require-dev'], true) && is_array($base[$key] ?? null) && is_array($restored[$key] ?? null)) {
                $names = [];
                foreach (array_unique([...array_keys($base[$key]), ...array_keys($restored[$key])]) as $name) {
                    if (($base[$key][$name] ?? null) !== ($restored[$key][$name] ?? null) || array_key_exists($name, $base[$key]) !== array_key_exists($name, $restored[$key])) {
                        $names[] = (string) $name;
                    }
                }
                $differs[] = $names === [] ? "the order of \"{$key}\"" : "\"{$key}\" for " . implode(', ', $names);
                continue;
            }
            $differs[] = "\"{$key}\"";
        }
        $what = $differs === [] ? 'the order of its keys' : implode('; ', $differs);
        fail('composer.json', "{$what} differs from the base branch. Only the constraint for {$package} may change.");
    }

    return $new;
}

/**
 * @param list<string> $hosts
 * @return list<string>|null What moved, or null when the lock could not be read.
 */
function check_composer_lock(?string $baseText, ?string $newText, ?array $composerJson, string $package, string $version, array $hosts): ?array
{
    $base = $baseText === null ? null : decode($baseText);
    $new = $newText === null ? null : decode($newText);
    if ($base === null) {
        fail('composer.lock', 'the base branch has no composer.lock that can be read to compare with.');
        return null;
    }
    if ($new === null) {
        fail('composer.lock', 'it is not a JSON object.');
        return null;
    }
    $baseEntries = lock_entries($base);
    $newEntries = lock_entries($new);
    if ($baseEntries === null || $newEntries === null) {
        fail('composer.lock', 'its "packages" or "packages-dev" is not a list of entries with a name and version.');
        return null;
    }

    $before = [];
    foreach ($baseEntries as ['section' => $section, 'entry' => $entry]) {
        $before[strtolower($entry['name'])] = ['section' => $section, 'entry' => $entry];
    }

    $seen = [];
    $target = [];
    $moved = [];
    foreach ($newEntries as ['section' => $section, 'entry' => $entry]) {
        $name = strtolower($entry['name']);
        if (isset($seen[$name])) {
            fail("composer.lock, {$entry['name']}", 'the package is listed more than once.');
        }
        $seen[$name] = true;
        if ($name === strtolower($package)) {
            $target[] = $entry['version'];
        }

        $old = $before[$name] ?? null;
        if ($old !== null && $old['section'] === $section && $old['entry'] === $entry) {
            continue;
        }

        foreach (entry_urls($entry) as [$kind, $url]) {
            $host = https_host($url);
            if ($host === null) {
                fail("composer.lock, {$entry['name']}", "its {$kind} URL is not an https URL: {$url}");
            } elseif (!in_array($host, $hosts, true)) {
                fail("composer.lock, {$entry['name']}", "its {$kind} URL is on {$host}, which is not an allowed package host.");
            }
        }
        if (array_key_exists('transport-options', $entry) && ($old === null || ($old['entry']['transport-options'] ?? null) !== $entry['transport-options'])) {
            fail("composer.lock, {$entry['name']}", 'its "transport-options" differ from the base branch.');
        }

        $from = $old === null ? 'new' : $old['entry']['version'];
        $to = $entry['version'];
        if ($old !== null && $from === $to) {
            // The same version at another commit, as a branch alias moves.
            $from .= '#' . substr((string) ($old['entry']['source']['reference'] ?? $old['entry']['dist']['reference'] ?? ''), 0, 12);
            $to .= '#' . substr((string) ($entry['source']['reference'] ?? $entry['dist']['reference'] ?? ''), 0, 12);
        }
        $moved[] = moved_safe($entry['name']) . ' ' . moved_safe($from) . ' -> ' . moved_safe($to);
    }
    foreach ($before as $name => ['entry' => $entry]) {
        if (!isset($seen[$name])) {
            $moved[] = moved_safe($entry['name']) . ' ' . moved_safe($entry['version']) . ' -> removed';
        }
    }

    if ($target === []) {
        fail("composer.lock, {$package}", 'the package is not in the lock file.');
    } elseif (count($target) === 1 && normalise_version($target[0]) !== normalise_version($version)) {
        fail("composer.lock, {$package}", "the package is at {$target[0]}, not {$version}.");
    }

    if (!is_string($new['content-hash'] ?? null)) {
        fail('composer.lock', 'it has no content-hash.');
    } elseif ($composerJson !== null) {
        $expected = array_unique(array_filter([content_hash($composerJson), content_hash($composerJson, false)]));
        if (!in_array($new['content-hash'], $expected, true)) {
            fail('composer.lock', 'its content-hash is not the one Composer computes for the new composer.json.');
        }
    }

    return $moved;
}

/**
 * The keys above a line, from the nearest less-indented lines before it, or null when one of them
 * is not a plain `key:` line.
 *
 * @param list<string> $lines
 * @return list<string>|null
 */
function yaml_parents(array $lines, int $index): ?array
{
    $indent = strlen($lines[$index]) - strlen(ltrim($lines[$index], ' '));
    $parents = [];
    for ($i = $index - 1; $i >= 0 && $indent > 0; $i--) {
        $line = rtrim($lines[$i], "\r");
        if (trim($line) === '' || str_starts_with(ltrim($line, ' '), '#')) {
            continue;
        }
        $lineIndent = strlen($line) - strlen(ltrim($line, ' '));
        if ($lineIndent >= $indent) {
            continue;
        }
        if (!preg_match('/^ *([A-Za-z0-9_.-]+|\'[^\']*\'|"[^"]*"): *$/', $line, $match)) {
            return null;
        }
        array_unshift($parents, trim($match[1], '\'"'));
        $indent = $lineIndent;
    }

    return $indent === 0 ? $parents : null;
}

function check_project_config(string $file, ?string $baseText, ?string $newText): void
{
    if ($baseText === null) {
        fail($file, 'the file is not on the base branch, and only existing project config files may change.');
        return;
    }
    if ($newText === null) {
        fail($file, 'the file could not be read.');
        return;
    }

    $baseLines = explode("\n", $baseText);
    $newLines = explode("\n", $newText);
    if (count($baseLines) !== count($newLines)) {
        fail($file, 'lines were added or removed. Only schemaVersion lines may change.');
        return;
    }

    $pattern = '/^( *schemaVersion: *)([\'"]?)([A-Za-z0-9._+-]+)\2( *(?:#.*)?\r?)$/D';
    foreach ($baseLines as $i => $line) {
        if ($line === $newLines[$i]) {
            continue;
        }
        $number = $i + 1;
        if (!preg_match($pattern, $line, $old) || !preg_match($pattern, $newLines[$i], $now)
            || $old[1] !== $now[1] || $old[2] !== $now[2] || $old[4] !== $now[4]) {
            fail($file, "line {$number} changed, and only schemaVersion lines may change.");
            continue;
        }
        $parents = yaml_parents($baseLines, $i);
        $indent = strlen($old[1]) - strlen(ltrim($old[1], ' '));
        $allowed = $parents !== null && (
            ($parents === ['system'] && $indent === 2)
            || (count($parents) === 2 && $parents[0] === 'plugins' && $indent === 4)
        );
        if (!$allowed) {
            fail($file, "line {$number} sets a schemaVersion outside system or plugins.<handle>.");
        }
    }
}

// `--content-hash` prints the hash for the composer.json on stdin, so it can be compared with
// Composer's own.
if (($argv[1] ?? '') === '--content-hash') {
    $content = decode((string) stream_get_contents(STDIN));
    $hash = $content === null ? null : content_hash($content);
    if ($hash === null) {
        fwrite(STDERR, "composer.json is not a JSON object.\n");
        exit(1);
    }
    echo $hash, "\n";
    exit(0);
}

$package = trim((string) getenv('PACKAGE'));
$version = trim((string) getenv('VERSION'));
$ref = trim((string) getenv('BASE_REF')) ?: 'HEAD';
$hostList = getenv('PACKAGE_HOSTS');
$hostList = $hostList === false ? DEFAULT_PACKAGE_HOSTS : $hostList;
$configFiles = preg_split('/\s+/', trim((string) getenv('PROJECT_CONFIG_FILES')), -1, PREG_SPLIT_NO_EMPTY) ?: [];

if ($package === '' || $version === '') {
    fwrite(STDOUT, "::error::PACKAGE and VERSION are required.\n");
    exit(1);
}

$hosts = [];
foreach (preg_split('/[\s,]+/', strtolower($hostList), -1, PREG_SPLIT_NO_EMPTY) ?: [] as $host) {
    if (!preg_match('/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/D', $host)) {
        fwrite(STDOUT, '::error::The package host "' . command_safe($host) . "\" is not a host name.\n");
        exit(1);
    }
    $hosts[] = $host;
}

$read = static fn (string $file): ?string => is_file($file) ? (file_get_contents($file) ?: null) : null;

$newComposerJsonText = $read('composer.json');
$composerJson = check_composer_json(base_text($ref, 'composer.json'), $newComposerJsonText, $package);
$moved = check_composer_lock(base_text($ref, 'composer.lock'), $read('composer.lock'), $composerJson, $package, $version, $hosts);
foreach ($configFiles as $file) {
    if (!preg_match('~^config/project/[A-Za-z0-9_./-]+\.ya?ml$~D', $file) || str_contains("/{$file}/", '/../')) {
        fail($file, 'it is not a project config file.');
        continue;
    }
    check_project_config($file, base_text($ref, $file), $read($file));
}

if ($failures !== []) {
    foreach ($failures as $failure) {
        fwrite(STDOUT, '::error::' . command_safe($failure) . "\n");
    }
    exit(1);
}

$moved ??= [];
$out = getenv('GITHUB_OUTPUT') ?: 'php://stdout';
$delimiter = 'MOVED_' . bin2hex(random_bytes(16));
file_put_contents(
    $out,
    'count=' . count($moved) . "\nmoved<<{$delimiter}\n" . implode("\n", $moved) . "\n{$delimiter}\n",
    FILE_APPEND,
);
fwrite(STDOUT, 'The content of composer.json, composer.lock' . ($configFiles === [] ? '' : ' and ' . count($configFiles) . ' project config file(s)') . " passed every check.\n");
