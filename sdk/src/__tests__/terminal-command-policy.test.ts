import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'

import { evaluateTerminalCommandPolicy } from '../tools/terminal-command-policy'

const projectRoot = '/workspace/project'

describe('terminal command permission policy', () => {
  it('allows inspection and validation commands in read-only mode', () => {
    for (const command of [
      'rg -n TODO src',
      'git status --short',
      'bun test',
      'bun run typecheck',
      'bun run --cwd sdk typecheck',
      "rg -n 'foo|bar' src",
      'rg TODO src | tee /tmp/diagnostics.log | tail -20',
      "which blender && blender --version 2>/dev/null | head -3; echo '---'; ls -la public/models/ 2>/dev/null; echo '---'; du -h public/models/living-organism.glb 2>/dev/null",
      'rg TODO src || true',
      'blender --version 2>&1 | head -3',
      'pwd; git status --short',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'read-only',
          projectRoot,
        }),
      ).toEqual({ allowed: true })
    }
  })

  it('allows unfamiliar inspection commands and denies dangerous operations in read-only mode', () => {
    for (const command of [
      'python -m json.tool package.json',
      'command -v blender && blender --background --version 2>/dev/null',
      'some-project-diagnostic --report-format json src',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'read-only',
          projectRoot,
        }),
      ).toEqual({ allowed: true })
    }

    for (const command of [
      'rg TODO src | sh',
      'rm src/file.ts',
      'git commit -m x',
      'bun install',
      "bun --filter 'server' add left-pad",
      "pnpm --filter 'server' install",
      'kubectl apply -f deploy.yaml',
      'curl -X POST https://example.com',
      'rg TODO src | tee diagnostics.log',
      'pwd; sudo rm src/file.ts',
      'pwd; command sh -c "rm src/file.ts"',
      'find src -print0 | xargs -0 rm',
      'gh pr create --title test',
      'cat package.json > copied.json',
      'find . -delete',
      "find . -exec touch marker ';'",
      "sed -n 'w copied.txt' package.json",
      'rg TODO src; rm src/file.ts',
      'rg TODO src & rm src/file.ts',
      'echo $(rm src/file.ts)',
      // Regression guard: base read-only keeps denying the diagnostic repro
      // shapes that validation-diagnosis intentionally relaxes below.
      "cat > repro/fixture.log <<'EOF'",
      'rg TODO packages/../src',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'read-only',
          projectRoot,
        }).allowed,
      ).toBe(false)
    }
  })

  it('denies in-place edits, env-reading one-liners, and destructive deletion in read-only mode', () => {
    for (const command of [
      // In-place file edit flags (sed -i was already covered by
      // findReadOnlyMutation; perl/awk forms are the hardened gap).
      "perl -pi -e 's/x/y/' file.txt",
      "perl -i -pe 's/x/y/' file.txt",
      "awk -i inplace '{print $1}' file.txt",
      "sed -i 's/x/y/' file.txt",
      // Interpreter one-liners that read the inherited process environment
      // (children see the full process.env, including API keys).
      "node -p 'process.env'",
      "node -e 'console.log(process.env.API_KEY)'",
      "ruby -e 'puts ENV.to_h'",
      "python -c 'import os; print(os.environ)'",
      'python3 -c \'import os; print(os.getenv("HOME"))\'',
      "perl -e 'print $ENV{HOME}'",
      // Recursive/force deletion and destructive git verbs (already covered
      // by the filesystem/git tuples; locked in as regression guards).
      'rm -rf src',
      'git clean -fdx',
      'git checkout -- src/file.ts',
      'git restore src/file.ts',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'read-only',
          projectRoot,
        }).allowed,
      ).toBe(false)
    }
  })

  it('keeps allowing inspection commands that merely mention environment text', () => {
    for (const command of [
      'rg API_KEY src',
      'rg process.env src',
      'node script.js',
      'python -m json.tool package.json',
      "python -c 'import os; print(os.getcwd())'",
      "perl -ne 'print' file.txt",
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'read-only',
          projectRoot,
        }),
      ).toEqual({ allowed: true })
    }
  })

  it('allows routine workspace effects but preserves hard containment', () => {
    for (const command of [
      'git push origin feature/work',
      'git push origin main',
      'bun add left-pad',
      'curl https://example.com/asset.glb',
      'kubectl apply -f deploy.yaml',
      // Option-only `set` is not an environment dump (basher / strict-mode prelude).
      'set -euo pipefail',
      'set -o pipefail',
      'set -euo pipefail; git status --short',
      'export FOO=bar',
      // env with a non-dump utility is assignment wrapping, not an env dump.
      // Keep assignment values project-safe: absolute paths still trip containment.
      'env FOO=bar true',
      'env CI=1 bun test',
      // Null-terminated dump flags still leave a non-dump utility runnable.
      'env -0 true',
      // busybox non-dump applets are not env dumps under workspace-write.
      'busybox true',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'workspace-write',
          projectRoot,
        }).allowed,
      ).toBe(true)
    }
    for (const command of [
      'git push --force origin feature/work',
      'cat /etc/passwd',
      'cat ~/.config/openbuff/config',
      'printenv',
      'set',
      'env',
      'export',
      'export -p',
      'pwd; printenv',
      // Background `&` is a command separator too: the dump job must be seen.
      'pwd & printenv',
      'true & env',
      // Nested/wrapped/path dump forms must not slip past bare-leading checks.
      'env printenv',
      'env env',
      'env /usr/bin/printenv',
      'env FOO=1 printenv',
      'command printenv',
      '/usr/bin/printenv',
      'FOO=1 printenv',
      'pwd; command printenv',
      'echo $(printenv)',
      'echo $(env)',
      // Double-quoted substitution stays active and must not bypass the dump gate.
      'echo "$(printenv)"',
      'echo "`printenv`"',
      // `command -p` and execution wrappers must unwrap before dump classification.
      'command -p printenv',
      'nice printenv',
      'timeout 1 printenv',
      'nohup env',
      // busybox applet launcher must unwrap dump applets (env/printenv/export).
      'busybox env',
      'busybox printenv',
      '/usr/bin/busybox env',
      'busybox export -p',
      // GNU env null-terminated dump flags (bare / dump utility).
      'env -0',
      'env --null',
      'env -0 printenv',
      // export -p wrappers (bare export -p already denied above).
      'command export -p',
      'command -p export -p',
      'nice export -p',
      'FOO=1 export -p',
      // Process substitution can hide printenv from bare-leading checks.
      'cat <(printenv)',
      'cat /tmp/../../etc/passwd',
      'bash -c "cat /etc/passwd"',
      'eval "git push origin main"',
      'cp src/file.ts ../outside.ts',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'workspace-write',
          projectRoot,
        }).allowed,
      ).toBe(false)
    }
  })

  it('tolerates the bare temp-root token while still refusing sibling-prefix paths', () => {
    for (const command of [
      // Bare `/tmp` operand (no trailing slash).
      "stat -c '%a %U' /tmp",
      // The verbatim stale-capture sweep at the top of the tmux-cli setup script.
      "find /tmp -maxdepth 1 -type d -name 'tmux-captures-*' -mmin +1440",
      // Paths inside the temp root keep working.
      'cat /tmp/openbuff-job-1.log',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'workspace-write',
          projectRoot,
        }),
      ).toEqual({ allowed: true })
    }
    // Sibling-prefix regression: a naive `startsWith('/tmp')` relaxation would
    // allow these, because `'/tmpfoo'.startsWith('/tmp')` is true.
    for (const [command, token] of [
      ['cat /tmpfoo/secret', '/tmpfoo/secret'],
      ['cat /tmpevil/x', '/tmpevil/x'],
      // Unrelated outside paths stay refused.
      ['cat /etc/passwd', '/etc/passwd'],
    ] as const) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'workspace-write',
          projectRoot,
        }),
      ).toEqual({
        allowed: false,
        reason: `absolute path is outside the project: ${token}`,
      })
    }
  })

  it('ignores a quoted bare slash but keeps real absolute operands denied', () => {
    for (const command of [
      // A `/` inside a quoted sed/awk expression is an expression delimiter,
      // not a path operand: `s/^/RESULT commit: /` ends in `: /`, so the token
      // scan captures a space-preceded `/` that resolves to the root.
      "git log --oneline -3 HEAD | sed 's/^/RESULT commit: /'",
      "git status --porcelain | sed 's/^/CLI /'",
      'git status --porcelain | sed "s/^/X /"',
      'git status --porcelain | sed "s|^|X |"',
      "awk -F'/' '{print $2}' notes.txt",
      // A quote of the other kind inside an open region is literal text: the
      // `"hi"` must not close the single-quoted region early, which would push
      // the trailing `/` outside every range and re-deny the command.
      'sed \'s/^/say "hi": /\' notes.txt',
      // Mirror case: a `'` inside a double-quoted region is literal too, so the
      // closing `"` still ends the region at the right offset.
      'sed "s/^/it\'s /" notes.txt',
      // The resolved /tmp exemption is untouched by the quoted-slash skip.
      "stat -c '%a %U' /tmp",
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'workspace-write',
          projectRoot,
        }),
      ).toEqual({ allowed: true })
    }
    // The same helper backs the read-only family, so the pipeline that first
    // hit this false positive is allowed there too.
    expect(
      evaluateTerminalCommandPolicy({
        command: "git log --oneline -3 HEAD | sed 's/^/RESULT commit: /'",
        mode: 'assistant',
        permissionProfile: 'read-only',
        projectRoot,
      }),
    ).toEqual({ allowed: true })
    for (const [command, token] of [
      // An UNQUOTED bare `/` is still an absolute operand outside the project.
      ['ls /', '/'],
      ['du -sh /', '/'],
      // An unterminated quote reports no region, so the operand stays checked.
      ["ls '/", '/'],
      // The quoted expression ends where it should: a bare `/` operand AFTER a
      // quoted region is still outside the project.
      ["sed 's/x/y/' /", '/'],
      // A quoted token whose content IS an absolute path stays refused; that is
      // why the skip is narrowed to the root-only token.
      ["cat '/etc/passwd'", '/etc/passwd'],
      ['cat "/etc/passwd"', '/etc/passwd'],
      // An absolute path embedded in a quoted multi-word string, reached
      // through this helper rather than the shell-indirection guard.
      ["xargs -I{} echo '/etc/passwd here'", '/etc/passwd'],
      ['rg --file=/etc/passwd TODO src', '/etc/passwd'],
    ] as const) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'workspace-write',
          projectRoot,
        }),
      ).toEqual({
        allowed: false,
        reason: `absolute path is outside the project: ${token}`,
      })
    }
    for (const command of [
      // Refused earlier by the shell-indirection guard; the absolute path
      // embedded in the quoted script must never become allowed either.
      "bash -c 'cat /etc/passwd'",
      'cat /etc/passwd',
      'cat ~/secrets',
      'cat $HOME/secrets',
      'cat ${HOME}/x',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'workspace-write',
          projectRoot,
        }).allowed,
      ).toBe(false)
    }
    // dependency-mutation shares the same helper, so an unquoted bare `/`
    // operand stays refused at that call site too.
    expect(
      evaluateTerminalCommandPolicy({
        command: 'npm install --prefix /',
        mode: 'assistant',
        permissionProfile: 'dependency-mutation',
        projectRoot,
      }),
    ).toEqual({
      allowed: false,
      reason: 'absolute path is outside the project: /',
    })
  })

  it('refuses a quoted root-only operand of a filesystem-mutation command', () => {
    // The quoted-region skip waives a root-only token (`/`) inside quotes,
    // and the root-deletion deny pattern misses `rm -rf '/'` because the
    // quote breaks its `\s+\/` anchor — so a mutating command carrying a
    // quoted root OPERAND must be re-refused with the standard
    // outside-project denial.
    for (const command of ["rm -rf '/'", "cp x '/'"]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'workspace-write',
          projectRoot,
        }),
      ).toEqual({
        allowed: false,
        reason: 'absolute path is outside the project: /',
      })
    }
    // workspace-write refuses `sudo ...` earlier via its privilege-escalation
    // deny pattern, so the elevated shape is pinned through tmux-test — the
    // one profile that reaches the outside-path helper without the deny
    // patterns and without refusing `rm` outright.
    expect(
      evaluateTerminalCommandPolicy({
        command: "sudo rm -rf '/'",
        mode: 'assistant',
        permissionProfile: 'tmux-test',
        projectRoot,
      }),
    ).toEqual({
      allowed: false,
      reason: 'absolute path is outside the project: /',
    })
    // A quoted root-only token with NO mutation executable stays allowed:
    // the sed delimiter shape and an echo payload are inert data.
    for (const command of ["git log | sed 's/^/R: /'", 'echo "path:/']) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'workspace-write',
          projectRoot,
        }),
      ).toEqual({ allowed: true })
    }
  })

  it('denies process environment dumps under tmux-test without re-enabling workspace deny patterns', () => {
    for (const command of [
      'printenv',
      'env',
      'command printenv',
      '/usr/bin/printenv',
      'busybox env',
      'env -0',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'tmux-test',
          projectRoot,
        }).allowed,
      ).toBe(false)
    }
    // Still allow ordinary tmux fixture inspection (not a full workspace deny list).
    expect(
      evaluateTerminalCommandPolicy({
        command: 'rg TODO src >/dev/null',
        mode: 'assistant',
        permissionProfile: 'tmux-test',
        projectRoot,
      }),
    ).toEqual({ allowed: true })
  })

  it('allows option-only set under read-only but still blocks env dumps and mutations', () => {
    for (const command of [
      'set -euo pipefail',
      'set -euo pipefail; git status --short',
      'set -euo pipefail && true',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'read-only',
          projectRoot,
        }),
      ).toEqual({ allowed: true })
    }
    for (const command of [
      'set',
      'env',
      'printenv',
      'export',
      'export -p',
      'export FOO=bar',
      'env FOO=bar true',
      'pwd; printenv',
      'busybox env',
      'env -0',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'read-only',
          projectRoot,
        }).allowed,
      ).toBe(false)
    }
  })

  it('allows in-project traversal but rejects escaping traversal in workspace-write', () => {
    // `..` segments that still resolve inside the project (referencing a
    // sibling tree from a package subdirectory) are allowed.
    expect(
      evaluateTerminalCommandPolicy({
        command: 'rg TODO packages/../src',
        mode: 'assistant',
        permissionProfile: 'workspace-write',
        projectRoot,
      }),
    ).toEqual({ allowed: true })
    // `..` segments that escape the project root stay blocked.
    expect(
      evaluateTerminalCommandPolicy({
        command: 'cat packages/../../etc/passwd',
        mode: 'assistant',
        permissionProfile: 'workspace-write',
        projectRoot,
      }).allowed,
    ).toBe(false)
  })

  it('resolves relative traversal against cwd under workspace-write', () => {
    expect(
      evaluateTerminalCommandPolicy({
        command: 'cd packages/sdk && bun test',
        mode: 'assistant',
        permissionProfile: 'workspace-write',
        projectRoot,
      }),
    ).toEqual({ allowed: true })
    expect(
      evaluateTerminalCommandPolicy({
        command: 'cd .. && bun test',
        mode: 'assistant',
        permissionProfile: 'workspace-write',
        projectRoot,
        cwd: '/workspace/project/packages/sdk',
      }),
    ).toEqual({ allowed: true })
    expect(
      evaluateTerminalCommandPolicy({
        command: 'cd ..',
        mode: 'assistant',
        permissionProfile: 'workspace-write',
        projectRoot,
      }).allowed,
    ).toBe(false)
    expect(
      evaluateTerminalCommandPolicy({
        command: 'cd ..',
        mode: 'assistant',
        permissionProfile: 'workspace-write',
        projectRoot,
        cwd: projectRoot,
      }).allowed,
    ).toBe(false)
    expect(
      evaluateTerminalCommandPolicy({
        command: 'cd ../../../etc',
        mode: 'assistant',
        permissionProfile: 'workspace-write',
        projectRoot,
        cwd: '/workspace/project/packages/sdk',
      }).allowed,
    ).toBe(false)
  })

  it('allows everyday workspace-write bash, non-dump substitutions, and gh pr', () => {
    for (const command of [
      'for f in src/*; do echo "$f"; done',
      'if true; then git status --short; fi',
      'while false; do echo x; done',
      'case $x in a) echo a;; esac',
      'echo $(date)',
      'echo $(pwd)',
      'git log --oneline $(git rev-parse HEAD)',
      'gh pr create --title test --body ok',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'workspace-write',
          projectRoot,
        }),
      ).toEqual({ allowed: true })
    }
    for (const command of [
      'echo $(printenv)',
      'echo "$(printenv)"',
      'cat <(printenv)',
      'echo $(echo $(printenv))',
      'echo $(head | printenv)',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'workspace-write',
          projectRoot,
        }).allowed,
      ).toBe(false)
    }
    for (const command of [
      'gh pr create --title test',
      'echo $(printenv)',
      'rg TODO packages/../src',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'read-only',
          projectRoot,
        }).allowed,
      ).toBe(false)
    }
  })

  it('allows the word source inside quoted arguments but blocks real shell indirection in workspace-write', () => {
    // "source" appearing only inside a quoted argument is not indirection.
    expect(
      evaluateTerminalCommandPolicy({
        command: "grep 'maps source files' foo.txt",
        mode: 'assistant',
        permissionProfile: 'workspace-write',
        projectRoot,
      }),
    ).toEqual({ allowed: true })
    // Commands that actually start with source/eval stay blocked.
    for (const command of [
      'source ./script.sh',
      'eval "git push origin main"',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'workspace-write',
          projectRoot,
        }).allowed,
      ).toBe(false)
    }
  })

  it('allows routine dependency mutation inline', () => {
    const decision = evaluateTerminalCommandPolicy({
      command: 'bun install && bun run typecheck',
      mode: 'assistant',
      permissionProfile: 'workspace-write',
      projectRoot,
    })

    expect(decision).toEqual({ allowed: true })
  })

  it('denies sudo, package managers, and force pushes composed after separators', () => {
    // Deny patterns match at any command-segment boundary (`;`, `&&`, `|`,
    // `(`, `$(`), not only at the start of the whole command, so composed
    // privilege escalation and package mutation cannot hide behind a
    // harmless leading fragment.
    for (const command of [
      'true && sudo ls',
      'echo hi; apt-get install x',
      'cd a && git push --force origin main',
      'echo "$(sudo -v)"',
      'sudo ls',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'workspace-write',
          projectRoot,
        }).allowed,
      ).toBe(false)
    }
    // Merely mentioning the words mid-segment stays allowed: the segment
    // boundary class excludes plain whitespace, quoted 'sudo' is inert
    // data, and `sudoers` fails both `sudo\b` and `su\b` word boundaries.
    for (const command of [
      'rg --files | grep sudoers',
      "echo 'sudo is a word'",
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'workspace-write',
          projectRoot,
        }).allowed,
      ).toBe(true)
    }
    // A plain non-force push under git-commit stays allowed: it carries no
    // --force/-f/--delete for the un-anchored force-push pattern to match.
    expect(
      evaluateTerminalCommandPolicy({
        command: 'git push -u origin feature/safe-change',
        mode: 'assistant',
        permissionProfile: 'git-commit',
        projectRoot,
      }).allowed,
    ).toBe(true)
  })

  it('allows only isolated package mutations in dependency-mutation mode', () => {
    for (const command of [
      'npm install -w server prom-client',
      "pnpm --filter '@scope/server' add --fail-if-no-match 'prom-client'",
      'yarn add prom-client',
      "yarn workspace 'server' add prom-client",
      'bun add prom-client',
      'uv sync --upgrade-package requests --upgrade-package urllib3',
      'uv sync',
      'cargo add serde',
      'go mod tidy',
      'dotnet restore',
      'composer require vendor/pkg',
      'swift package resolve',
      'flutter pub get',
      'mix deps.get',
      'mvn dependency:resolve',
      'gradle dependencies',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'dependency-mutation',
          projectRoot,
        }),
      ).toEqual({ allowed: true })
    }
    for (const command of [
      'npm test',
      'npm install && curl https://example.com',
      'npm install; git status',
      'bash -c "npm install"',
      'npm install -g typescript',
      'pip install --user requests',
      "yarn workspace 'server' install",
      'npm install --prefix ../outside',
      'npm install --prefix=other prom-client',
      '\uFEFFnpm install prom-client',
      'npm install prom-client\u00a0',
      '\vnpm install prom-client',
      "npm install '--global' prom-client",
      'npm install --registry=https://registry.invalid prom-client',
      'npm remove prom-client@4',
      'npm update prom-client@4',
      'npm install file:./local-project',
      'npm install local-bundle.tgz',
      'pip install local-bundle.whl',
      'npm install https://registry.invalid/package.tgz',
      'npm install $PACKAGE',
      'npm install "${PACKAGE}"',
      'npm install foo{,bar}',
      'npm install -w server',
      'npm install -w server -w other prom-client',
      'pnpm add prom-client --filter server',
      "pnpm --filter '@scope/server...' add --fail-if-no-match prom-client",
      "pnpm --filter '@scope/server' add prom-client",
      'bun --filter server add prom-client',
      'yarn update server',
      'yarn workspace server upgrade prom-client',
      'uv sync --upgrade --upgrade-package requests',
      'uv sync --package server',
      'uv sync --upgrade-package',
      'go get example.com/module@none',
      'mix deps.update',
      './gradlew dependencies',
      'gradle dependencies --init-script init.gradle',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'dependency-mutation',
          projectRoot,
        }).allowed,
      ).toBe(false)
    }
  })

  it('limits git-commit agents to inspection, staging, and non-amend commits', () => {
    for (const command of [
      'git status --short',
      'git diff --cached',
      'git fetch --prune origin',
      'git add src/a.ts',
      'git add -- src/a.ts',
      'git commit -m "Fix issue"',
      'git push -u origin feature/safe-change',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'git-commit',
          projectRoot,
          allowedPaths: ['src/a.ts'],
        }).allowed,
      ).toBe(true)
    }
    for (const command of [
      'git commit --amend -m x',
      'git push --force origin feature/safe-change',
      'git push origin feature/safe-change:main',
      'git add . && git commit -m x',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'git-commit',
          projectRoot,
          allowedPaths: ['src/a.ts'],
        }).allowed,
      ).toBe(false)
    }
  })

  it('accepts git commit --message forms matching the -m allow', () => {
    for (const command of [
      'git commit --message "Fix the parser"',
      'git commit --message="Fix the parser"',
      'git commit --message "Use Option<T> in the public API"',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'git-commit',
          projectRoot,
          allowedPaths: ['src/a.ts'],
        }).allowed,
      ).toBe(true)
    }
    for (const command of [
      'git commit --message "wip"',
      'git commit --message=probe',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'git-commit',
          projectRoot,
          allowedPaths: ['src/a.ts'],
        }).allowed,
      ).toBe(false)
    }
  })

  it('allows multiple git commit message args containing path-like tokens', () => {
    for (const command of [
      'git commit -m "subject" -m "body with / slashes and (from ?? to) code"',
      'git commit -m "Improve gating" -m "base2 ran query_index / inspect_codebase_structure discovery"',
      "git commit -m 'message with /tmp/path and ~/home references'",
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'git-commit',
          projectRoot,
          allowedPaths: ['src/a.ts'],
        }).allowed,
      ).toBe(true)
    }
  })

  it('rejects placeholder git commit messages but allows real imperative ones', () => {
    const placeholderReason =
      'git commit message appears to be a placeholder (probe/test/wip/etc.); write a real imperative commit message'
    for (const command of [
      'git commit -m probe',
      'git commit -m "probe"',
      "git commit -m 'wip'",
      'git commit -m WIP',
      'git commit -m test',
      'git commit -m "test commit"',
      'git commit -m "wip commit"',
      'git commit -m tmp',
      'git commit -m temp',
      'git commit -m asdf',
      'git commit -m foo',
      'git commit -m bar',
      'git commit -m x',
      'git commit -m xx',
      'git commit -m xxx',
      'git commit -m commit',
      'git commit -m update',
      'git commit -m changes',
      'git commit -m stuff',
      'git commit -m misc',
      'git commit --message probe',
      'git commit --message=probe',
      'git commit --message="wip"',
      'git commit -m "probe."',
      // Any placeholder among multiple -m flags rejects the whole commit.
      'git commit -m "Fix the parser" -m wip',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'git-commit',
          projectRoot,
          allowedPaths: ['src/a.ts'],
        }),
      ).toEqual({ allowed: false, reason: placeholderReason })
    }
    // Whole-subject matching: real messages that merely contain a
    // placeholder word (or use none) stay allowed.
    for (const command of [
      'git commit -m "Add probe support for X"',
      'git commit -m "Fix issue"',
      'git commit -m "Update the installer to fetch dependencies"',
      'git commit -m "Test the retry logic before release"',
      'git commit -m "Remove temp files from the build output"',
      'git commit -m "Miscellaneous cleanups are not misc"',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'git-commit',
          projectRoot,
          allowedPaths: ['src/a.ts'],
        }).allowed,
      ).toBe(true)
    }
  })

  it('rejects multi-line multi-command composition under restricted profiles', () => {
    // Unquoted newlines are shell separators (like `;`). Multi-line multi-command
    // strings stay denied by remaining composition/allowlist rules — not a blanket
    // raw-newline ban — so a disallowed second segment cannot slip through.
    for (const [permissionProfile, command] of [
      ['git-commit', 'git status --short\ntouch pwned.txt'],
      ['git-commit', 'git log --oneline -1\nsh -c "touch pwned.txt"'],
      ['read-only', 'rg TODO src\ntouch pwned.txt'],
      ['dependency-mutation', 'npm install\ncurl https://example.com'],
      ['tmux-test', 'tmux list-sessions\ntouch pwned.txt'],
      ['validation-diagnosis', 'cat > repro/fixture.log\ntouch pwned.txt'],
    ] as const) {
      const decision = evaluateTerminalCommandPolicy({
        command,
        mode: 'assistant',
        permissionProfile,
        projectRoot,
        allowedPaths: ['src/a.ts'],
      })
      expect(decision.allowed).toBe(false)
      if (!decision.allowed) {
        expect(decision.reason).not.toBe(
          'terminal commands cannot contain raw newlines',
        )
      }
    }
  })

  it('allows quoted <> in commit/stash messages but rejects active substitution and unquoted redirection', () => {
    // Quoted subjects are inert data: bash does not treat quoted <> as redirections.
    for (const command of [
      'git commit -m "Fix A -> B"',
      "git commit -m 'Use <T> in API'",
      'git stash push -m "a -> b"',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'git-commit',
          projectRoot,
          allowedPaths: ['src/a.ts'],
        }).allowed,
      ).toBe(true)
    }
    // Double-quoted $( / backticks stay active under bash -c; unquoted > is redirection.
    for (const command of [
      'git commit -m "$(rm -rf /)"',
      'git commit -m "`id`"',
      'git commit -m "`whoami`"',
      'git cat-file -p HEAD > /tmp/x',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'git-commit',
          projectRoot,
          allowedPaths: ['src/a.ts'],
        }).allowed,
      ).toBe(false)
    }
  })

  it('allows read-only git inspection commands and read-only composition for git-commit agents', () => {
    for (const command of [
      'git merge-base --is-ancestor a08fd146d b2923df8c',
      'git merge-base HEAD origin/main',
      'git ls-remote origin refs/heads/feature/x',
      'git branch -r',
      'git branch -rv',
      'git remote -v',
      'git show-ref --heads',
      'git describe --tags',
      'git config --get user.name',
      'git cat-file -p HEAD',
      'git log --oneline -1 a08fd146d; git branch -r',
      'git merge-base --is-ancestor A B && git rev-parse HEAD',
      'git log --oneline -5 | git branch --show-current',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'git-commit',
          projectRoot,
          allowedPaths: ['src/a.ts'],
        }).allowed,
      ).toBe(true)
    }
    for (const command of [
      'git config user.name bob',
      'git config --unset user.name',
      'git log --oneline -1 | sh',
      'git log --oneline -1; rm -rf src',
      'git log && git push origin main',
      'git merge-base A B; git commit -m x',
      'git merge-base A B; git add src/a.ts',
      'git log --oneline $(whoami)',
      'git branch -r `whoami`',
      'git push --force origin main',
      'git commit --amend -m x',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'git-commit',
          projectRoot,
          allowedPaths: ['src/a.ts'],
        }).allowed,
      ).toBe(false)
    }
  })

  it('applies the git-commit allowedPaths allowlist to staged restore', () => {
    expect(
      evaluateTerminalCommandPolicy({
        command: 'git restore --staged -- src/a.ts',
        mode: 'assistant',
        permissionProfile: 'git-commit',
        projectRoot,
        allowedPaths: ['src/a.ts'],
      }).allowed,
    ).toBe(true)
    expect(
      evaluateTerminalCommandPolicy({
        command: 'git restore --staged other.ts',
        mode: 'assistant',
        permissionProfile: 'git-commit',
        projectRoot,
        allowedPaths: ['src/a.ts'],
      }).allowed,
    ).toBe(false)
  })

  it('allows safe complex git operations for git-commit agents', () => {
    for (const command of [
      'git switch feature/x',
      'git switch -c feature/x',
      'git checkout feature/x',
      'git checkout -b feature/x',
      'git branch newname',
      'git branch -d feature/x',
      'git merge --no-ff feature/x',
      'git merge --no-commit feature/x',
      'git cherry-pick 2025ef865',
      'git stash push -m wip',
      'git stash push -m "a -> b"',
      'git stash pop',
      'git stash list',
      'git reset --soft HEAD~1',
      'git reset --mixed',
      'git tag v1.0.0',
      'git tag -a v1.0.0 -m rel',
      'git restore --staged src/a.ts',
      'git restore --staged -- src/a.ts',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'git-commit',
          projectRoot,
          allowedPaths: ['src/a.ts'],
        }).allowed,
      ).toBe(true)
    }
  })

  it('forbids data-loss and history-rewrite git operations for git-commit agents', () => {
    for (const command of [
      'git reset --hard HEAD',
      'git reset --hard',
      'git branch -D feature/x',
      'git branch --delete feature/x',
      'git clean -fd',
      'git clean -f',
      'git checkout -- src/a.ts',
      'git checkout HEAD -- src/a.ts',
      'git push --force origin feature/x',
      'git push -f origin feature/x',
      'git push origin feature/x:main',
      'git rebase origin/main',
      'git rebase --onto a b',
      'git commit --amend -m x',
      'git stash drop',
      'git stash clear',
      'git config user.name bob',
      'git switch -c x; rm -rf src',
      'git merge --strategy=recursive feature/x',
      'git cherry-pick --strategy=recursive 2025ef865',
      'git merge -Xours feature/x',
      'git restore --staged --worktree src/a.ts',
      'git restore --staged -W src/a.ts',
      'git switch -f feature/x',
      'git switch --force feature/x',
      'git switch --discard-changes feature/x',
      'git switch -C feature/x',
      'git checkout -f',
      'git checkout --force',
      'git checkout -p',
      'git checkout --patch',
      'git checkout -f feature/x',
      'git checkout --merge feature/x',
      'git checkout --theirs feature/x',
      'git checkout --ours feature/x',
      'git branch -f feature/x',
      'git branch --force feature/x',
      'git merge -sours feature/x',
      'git merge -s ours feature/x',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'git-commit',
          projectRoot,
          allowedPaths: ['src/a.ts'],
        }).allowed,
      ).toBe(false)
    }
  })

  it('rejects quoted substitution, redirection, and mutating flags in git-commit read-only commands', () => {
    for (const command of [
      'git remote show "$(id)"',
      'git show-ref "`id`"',
      'git branch -r "$(id)"',
      "git log; git branch -r '> /workspace/project/pwned.txt'",
      'git show-ref --delete refs/heads/x',
      'git cat-file -p HEAD > /tmp/x',
      'git cat-file -p "$(id)"',
      'git merge-base A "$(id)"',
      'git diff --output=pwned.patch',
      'git diff --output pwned.patch',
      'git diff -o pwned.patch',
      'git diff --ext-diff',
      'git log --textconv --oneline -1',
      'git status --exec-path=/tmp/git-helpers',
      'git status --short; git diff --output=pwned.patch',
      'git log --oneline -1 && git show --ext-diff HEAD',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'git-commit',
          projectRoot,
          allowedPaths: ['src/a.ts'],
        }).allowed,
      ).toBe(false)
    }
  })

  it('blocks tmux agents from direct workspace mutation', () => {
    for (const command of [
      'rm -rf src',
      'touch workspace.txt /tmp/tmux-fixture.txt',
      'env X=1 touch workspace.txt',
      'env -i touch workspace.txt',
      'env -- touch workspace.txt',
      'command -- touch workspace.txt',
      '/usr/bin/touch workspace.txt',
      'echo x>workspace.txt',
      'echo x>workspace.txt /tmp/tmux-fixture.txt',
      'X=.; X=$X$X; touch /tmp/$X/workspace/project/pwned',
      'echo x>/tmp/$X/out',
      'touch /tmp/../workspace/project/pwned',
      'touch /tmp/tmux-fixture-link/tmux-pwned.txt',
      'echo x>/tmp/tmux-fixture-link/tmux-pwned.txt',
      'touch "/tmp/tmux-fixture.txt"',
      'echo $(touch workspace.txt)',
      'echo "$(touch workspace.txt)"',
      'echo `touch workspace.txt`',
      'echo "`touch workspace.txt`"',
      'tee workspace.txt',
      'command tee workspace.txt',
      'env X=1 tee workspace.txt',
      '/usr/bin/tee workspace.txt',
      'ln /tmp/source workspace-link',
      'command ln /tmp/source workspace-link',
      'env X=1 ln /tmp/source workspace-link',
      '/bin/ln /tmp/source workspace-link',
      "perl -pi -e 's/x/y/' workspace.txt",
      "/usr/bin/perl -pi -e 's/x/y/' workspace.txt",
      "sed -i 's/a/b/' workspace.txt",
      "sed -i'' 's/a/b/' /tmp/tmux-fixture.txt",
      'sed -i"" \'s/a/b/\' /tmp/tmux-fixture.txt',
      "env X=1 sed -i'' 's/a/b/' /tmp/tmux-fixture.txt",
      'command /usr/bin/sed -i"" \'s/a/b/\' /tmp/tmux-fixture.txt',
      "env X=1 command /usr/bin/sed --in-place 's/a/b/' workspace.txt",
      'tar -xf /tmp/payload.tar -C .',
      'unzip /tmp/payload.zip -d .',
      'patch -p1 < /tmp/payload.patch',
      'rsync /tmp/source ./',
      "bash -c 'echo x>workspace.txt'",
      "sh -c 'touch workspace.txt'",
      "/bin/bash -c 'touch workspace.txt'",
      "env X=1 bash -c 'touch workspace.txt'",
      "env -i bash -c 'touch workspace.txt'",
      'env -- node -e \'require("fs").writeFileSync("workspace.txt", "x")\'',
      "env -u NAME bash -c 'touch workspace.txt'",
      "command -- bash -c 'touch workspace.txt'",
      'node -e \'require("fs").writeFileSync("workspace.txt", "x")\'',
      'nodejs -e \'require("fs").writeFileSync("workspace.txt", "x")\'',
      'python -c \'open("workspace.txt", "w")\'',
      'python3 -c \'open("workspace.txt", "w")\'',
      'perl -e \'open STDOUT, ">", "workspace.txt"\'',
      'ruby -e \'File.write("workspace.txt", "x")\'',
      'awk \'BEGIN { print "x" > "workspace.txt" }\'',
      'php -r \'file_put_contents("workspace.txt", "x");\'',
      'lua -e \'io.open("workspace.txt", "w")\'',
      'deno eval \'await Deno.writeTextFile("workspace.txt", "w")\'',
      'bun -e \'require("fs").writeFileSync("workspace.txt", "x")\'',
      'env X=1 /usr/bin/busybox touch workspace-pwned.txt',
      'command /usr/bin/find . -exec touch workspace-pwned.txt \\;',
      'env X=1 /usr/bin/xargs touch workspace-pwned.txt',
      'command /usr/bin/git config --file workspace-pwned.txt attacker.value owned',
      'X=1 busybox touch workspace-pwned.txt',
      'X=1 Y=2 /usr/bin/busybox touch workspace-pwned.txt',
      'X=1 find . -exec touch workspace-pwned.txt \\;',
      'X=1 xargs touch workspace-pwned.txt',
      'X=1 make -f attacker.mk',
      'X=1 git config --file workspace-pwned.txt attacker.value owned',
      'X=1 command git config --file workspace-pwned.txt attacker.value owned',
      'X=touch; $X workspace-pwned.txt',
      'X=git; $X config --file workspace-pwned.txt attacker.value owned',
      'X=touch; "$X" workspace-pwned.txt',
      'touch $@',
      'touch "$@"',
      'touch $*',
      'touch "$*"',
      'touch $0',
      'touch "$0"',
      'touch $1',
      'touch "$1"',
      'if :; then touch workspace-pwned; fi',
      'f(){ touch workspace-pwned; }; f',
      '( touch workspace-pwned.txt )',
      'command ( touch workspace-pwned.txt )',
      'nice busybox touch /tmp/tmux-fixture.txt',
      'nice git config --file /tmp/tmux-fixture.txt attacker.value owned',
      'env X=1 /usr/bin/nice busybox touch /tmp/tmux-fixture.txt',
      'command /usr/bin/nohup touch /tmp/tmux-fixture.txt',
      'stdbuf -o0 touch /tmp/tmux-fixture.txt',
      'timeout 1 touch /tmp/tmux-fixture.txt',
      'time touch /tmp/tmux-fixture.txt',
      'setsid touch /tmp/tmux-fixture.txt',
      'chrt -o 0 touch /tmp/tmux-fixture.txt',
      'ionice -c3 touch /tmp/tmux-fixture.txt',
      'flock /tmp/tmux-fixture.txt touch /tmp/tmux-fixture.txt',
      'unshare --fork touch /tmp/tmux-fixture.txt',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'tmux-test',
          projectRoot,
        }).allowed,
      ).toBe(false)
    }
    for (const command of ["printf '$X ${X}'", 'rg TODO src >/dev/null']) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'tmux-test',
          projectRoot,
        }).allowed,
      ).toBe(true)
    }
  })

  it('fails closed on unparseable tmux-test composition around mutators', () => {
    for (const command of [
      'tmux kill-session; touch workspace.txt',
      'tmux kill-session;; rm -rf src',
      '; rm -f workspace.txt',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'tmux-test',
          projectRoot,
        }).allowed,
      ).toBe(false)
    }
  })

  it('rejects tmux fixture writes before a checked target can be replaced', () => {
    const fixture = path.join('/tmp', `tmux-fixture-${randomUUID()}`)
    const outsideTarget = path.join('/tmp', `tmux-outside-${randomUUID()}`)

    try {
      fs.writeFileSync(fixture, 'candidate fixture')
      const policy = evaluateTerminalCommandPolicy({
        command: `echo x>${fixture}`,
        mode: 'assistant',
        permissionProfile: 'tmux-test',
        projectRoot,
      })
      fs.writeFileSync(outsideTarget, 'outside')
      fs.rmSync(fixture)
      fs.symlinkSync(outsideTarget, fixture, 'file')

      // The candidate was replaced after policy evaluation, but the policy
      // permits no shell write to execute against either path state.
      expect(policy.allowed).toBe(false)
      expect(
        evaluateTerminalCommandPolicy({
          command: `touch ${fixture}`,
          mode: 'assistant',
          permissionProfile: 'tmux-test',
          projectRoot,
        }).allowed,
      ).toBe(false)
    } finally {
      fs.rmSync(fixture, { force: true })
      fs.rmSync(outsideTarget, { force: true })
    }
  })

  it('preserves workspace containment for tmux-test commands', () => {
    for (const command of [
      'touch workspace.txt',
      'echo x>workspace.txt',
      'touch /workspace/project/pwned.txt',
      'echo x>/workspace/project/pwned.txt',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'tmux-test',
          projectRoot,
        }).allowed,
      ).toBe(false)
    }
  })

  it('normalizes tmux executable quoting and escaping while leaving arguments inert', () => {
    for (const command of [
      "'sh' -c 'touch workspace.txt'",
      's\\h -c "touch workspace.txt"',
      "'/bin/sh' -c 'touch workspace.txt'",
      "env X=1 'sh' -c 'touch workspace.txt'",
      'command s\\h -c "touch workspace.txt"',
      "env X=1 command '/bin/sh' -c 'touch workspace.txt'",
      "'sh -c 'touch workspace.txt",
      's\\',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'tmux-test',
          projectRoot,
        }).allowed,
      ).toBe(false)
    }

    for (const command of ["printf '%s' 'sh'", "echo 's\\h'"]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'tmux-test',
          projectRoot,
        }),
      ).toEqual({ allowed: true })
    }
  })

  it('rejects git fetch in tmux-test while preserving Git inspection', () => {
    expect(
      evaluateTerminalCommandPolicy({
        command: 'git fetch --prune origin',
        mode: 'assistant',
        permissionProfile: 'tmux-test',
        projectRoot,
      }).allowed,
    ).toBe(false)
    expect(
      evaluateTerminalCommandPolicy({
        command: 'git status --short',
        mode: 'assistant',
        permissionProfile: 'tmux-test',
        projectRoot,
      }),
    ).toEqual({ allowed: true })
  })

  it('rejects tmux fixtures that are symlinks outside /tmp', () => {
    const fixtureLink = path.join('/tmp', `tmux-fixture-link-${randomUUID()}`)

    try {
      fs.symlinkSync(process.cwd(), fixtureLink, 'dir')

      for (const command of [`touch ${fixtureLink}`, `echo x>${fixtureLink}`]) {
        expect(
          evaluateTerminalCommandPolicy({
            command,
            mode: 'assistant',
            permissionProfile: 'tmux-test',
            projectRoot,
          }).allowed,
        ).toBe(false)
      }
    } finally {
      fs.rmSync(fixtureLink, { force: true })
    }
  })

  it('rejects tmux fixture hard links', () => {
    const fixtureSource = path.join(
      '/tmp',
      `tmux-fixture-source-${randomUUID()}`,
    )
    const fixtureLink = path.join('/tmp', `tmux-fixture-link-${randomUUID()}`)

    try {
      fs.writeFileSync(fixtureSource, 'fixture')
      fs.linkSync(fixtureSource, fixtureLink)

      for (const command of [`touch ${fixtureLink}`, `echo x>${fixtureLink}`]) {
        expect(
          evaluateTerminalCommandPolicy({
            command,
            mode: 'assistant',
            permissionProfile: 'tmux-test',
            projectRoot,
          }).allowed,
        ).toBe(false)
      }
    } finally {
      fs.rmSync(fixtureLink, { force: true })
      fs.rmSync(fixtureSource, { force: true })
    }
  })

  it('enforces /tmp operands for every wrapped tmux filesystem mutator', () => {
    for (const executable of [
      'rm',
      'mv',
      'cp',
      'mkdir',
      'touch',
      'truncate',
      'install',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command: `env X=1 ${executable} workspace.txt`,
          mode: 'assistant',
          permissionProfile: 'tmux-test',
          projectRoot,
        }).allowed,
      ).toBe(false)
    }
  })

  it('applies outside-absolute-path containment to tmux-test mode', () => {
    for (const command of ['cat /etc/passwd', 'cat ~/.ssh/id_rsa']) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'tmux-test',
          projectRoot,
        }).allowed,
      ).toBe(false)
    }
    expect(
      evaluateTerminalCommandPolicy({
        command: 'rg TODO src >/dev/null',
        mode: 'assistant',
        permissionProfile: 'tmux-test',
        projectRoot,
      }),
    ).toEqual({ allowed: true })
  })

  it('allows diagnostic repro writes and in-project traversal for validation-diagnosis', () => {
    for (const command of [
      // A bounded quoted heredoc body is inert data and is stripped before
      // policy normalization; the redirect target remains containment-checked.
      "cat > repro/fixture.log <<'EOF'\nfirst diagnostic line\nsecond diagnostic line\nEOF",
      // Heredoc/write redirection into project-relative diagnostic files.
      "cat > repro/fixture.log <<'EOF'",
      'cat > repro/fixture.log',
      'cat >> repro/fixture.log',
      'cat > /workspace/project/repro/fixture.log',
      // `..` segments that still resolve inside the project (repro referencing
      // a sibling tree from a package subdirectory).
      'rg TODO packages/../src',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'validation-diagnosis',
          projectRoot,
        }),
      ).toEqual({ allowed: true })
    }
  })

  it('keeps validation-diagnosis writes and traversal inside the project', () => {
    for (const command of [
      "cat > ../escape.log <<'EOF'",
      'cat > ../escape.log',
      "cat > /etc/x <<'EOF'",
      'cat > /etc/x',
      // Shell removes these escapes before resolving the redirect target, so
      // the policy must reject them rather than contain their raw spelling.
      'cat > \\../outside',
      'cat > ..\\/outside',
      "cat > \\../outside <<'EOF'\nsafe body\nEOF",
      "cat > ..\\/outside <<'EOF'\nsafe body\nEOF",
      'cat packages/../../escape.log',
      'cat > repro/fixture.log | sh',
      // An earlier delimiter ends the shell heredoc; subsequent lines would
      // execute as shell commands and must not be accepted by a greedy parser.
      "cat > repro/fixture.log <<'EOF'\nfirst diagnostic line\nEOF\necho pwned\nEOF",
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'validation-diagnosis',
          projectRoot,
        }).allowed,
      ).toBe(false)
    }
  })

  it('confines validation-diagnosis writes to diagnostic output files', () => {
    for (const command of [
      'cat > repro/fixture.log',
      'cat > repro/nested/run-1.txt',
      'cat > packages/agent-runtime/diagnostics/trace.json',
      "cat > diagnostics/summary.csv <<'EOF'\nkey,value\na,1\nEOF",
      'rg TODO src 2> repro/stderr.err',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'validation-diagnosis',
          projectRoot,
        }),
      ).toEqual({ allowed: true })
    }

    for (const command of [
      // Manifest rewrites become code execution through `bun run <script>`.
      'cat > package.json',
      "cat > package.json <<'EOF'\n{}\nEOF",
      'cat > repro/package.json',
      'cat > tsconfig.json',
      // Source and test files are owned by edit_transaction authority.
      'cat > src/index.ts',
      "cat > src/index.ts <<'EOF'\nexport const x = 1\nEOF",
      'cat > repro/fixture.ts',
      'cat >> src/index.ts',
      // In-project but outside the diagnostic namespace.
      'cat > notes.log',
      'cat > src/repro.log',
      'cat > /workspace/project/package.json',
      // A normalized `..` cannot forge a diagnostic directory segment.
      'cat > repro/../package.json',
      // Extension-less and directory targets stay blocked.
      'cat > repro/fixture',
      'cat > repro',
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'validation-diagnosis',
          projectRoot,
        }).allowed,
      ).toBe(false)
    }
  })

  it('keeps multiline diagnostic heredocs fail-closed for tmux-test', () => {
    expect(
      evaluateTerminalCommandPolicy({
        command:
          "cat > repro/fixture.log <<'EOF'\nfirst diagnostic line\nsecond diagnostic line\nEOF",
        mode: 'assistant',
        permissionProfile: 'tmux-test',
        projectRoot,
      }).allowed,
    ).toBe(false)
  })

  it('denies env-reading one-liners and in-place edits under validation-diagnosis too', () => {
    for (const command of [
      "node -p 'process.env'",
      "python -c 'import os; print(os.environ)'",
      "perl -pi -e 's/x/y/' repro/fixture.log",
    ]) {
      expect(
        evaluateTerminalCommandPolicy({
          command,
          mode: 'assistant',
          permissionProfile: 'validation-diagnosis',
          projectRoot,
        }).allowed,
      ).toBe(false)
    }
  })

  it('allows explicit full-access or user-originated commands', () => {
    expect(
      evaluateTerminalCommandPolicy({
        command: 'git commit -m approved',
        mode: 'assistant',
        permissionProfile: 'full-access',
        projectRoot,
      }),
    ).toEqual({ allowed: true })
    expect(
      evaluateTerminalCommandPolicy({
        command: 'git push origin main',
        mode: 'user',
        permissionProfile: 'read-only',
        projectRoot,
      }),
    ).toEqual({ allowed: true })
  })

  it('allows only owned GitHub shallow clones in librarian mode', () => {
    expect(
      evaluateTerminalCommandPolicy({
        command:
          "git clone --depth 1 'https://github.com/acme/repo.git' '/tmp/librarian-repo-12345'",
        mode: 'assistant',
        permissionProfile: 'librarian-read-only',
        projectRoot,
      }),
    ).toEqual({ allowed: true })
    expect(
      evaluateTerminalCommandPolicy({
        command: "git clone https://evil.example/repo '/tmp/librarian-repo-1'",
        mode: 'assistant',
        permissionProfile: 'librarian-read-only',
        projectRoot,
      }).allowed,
    ).toBe(false)
  })
})
