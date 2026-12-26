/**
 * Packaging: a fresh checkout must pack with its build output.
 *
 * `dist/` is gitignored, so a git install (`npm install
 * github:richardhealy/abacus`, the install route the integration guide gives
 * while abacus is not on a registry) starts from a tree with no `dist/`. npm
 * clones the repo, installs its dev dependencies and runs `npm pack`, which runs
 * the `prepare` script. Without a build in `prepare`, the installed package has
 * no `dist/index.js` and `import 'abacus'` fails with ERR_MODULE_NOT_FOUND.
 *
 * The test reproduces that: it copies the tracked files into a temporary
 * directory (so no `dist/` from a local build leaks in), links the existing
 * `node_modules`, and packs.
 */
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));

interface PackResult {
  files: { path: string }[];
}

/** Parse `npm pack --json` output, skipping any lifecycle-script lines before it. */
function parsePackJson(stdout: string): PackResult[] {
  const start = stdout.search(/^\[/m);
  if (start === -1) throw new Error(`no JSON in npm pack output:\n${stdout}`);
  return JSON.parse(stdout.slice(start)) as PackResult[];
}

describe('packing a fresh checkout', () => {
  let checkout: string;
  let packed: string[];
  let distBeforePack: boolean;

  beforeAll(() => {
    checkout = mkdtempSync(join(tmpdir(), 'abacus-pack-'));
    const tracked = execFileSync('git', ['ls-files', '-z'], {
      cwd: root,
      encoding: 'utf8',
    })
      .split('\0')
      .filter((path) => path !== '' && existsSync(join(root, path)));
    for (const path of tracked) {
      mkdirSync(dirname(join(checkout, path)), { recursive: true });
      copyFileSync(join(root, path), join(checkout, path));
    }
    symlinkSync(join(root, 'node_modules'), join(checkout, 'node_modules'), 'dir');
    distBeforePack = existsSync(join(checkout, 'dist'));

    const stdout = execFileSync('npm', ['pack', '--dry-run', '--json'], {
      cwd: checkout,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const [result] = parsePackJson(stdout);
    packed = (result?.files ?? []).map((file) => file.path);
  }, 120_000);

  afterAll(() => {
    if (checkout !== undefined) rmSync(checkout, { recursive: true, force: true });
  });

  it('starts from a tree with no build output', () => {
    expect(distBeforePack).toBe(false);
  });

  it('builds dist/ before packing, so the entry points exist', () => {
    expect(packed).toContain('dist/index.js');
    expect(packed).toContain('dist/index.d.ts');
  });

  it('packs no sources, tests or tooling', () => {
    const outside = packed.filter(
      (path) =>
        !path.startsWith('dist/') &&
        !['package.json', 'README.md', 'CHANGELOG.md', 'LICENSE'].includes(path),
    );
    expect(outside).toEqual([]);
  });
});

