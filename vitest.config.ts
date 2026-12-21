import { configDefaults, defineConfig } from 'vitest/config'

// Kept separate from electron.vite.config.ts (which vitest does not read). The default
// environment stays `node`; DOM tests opt in per file with `// @vitest-environment jsdom`.
export default defineConfig({
  test: {
    environment: 'node',
    // Tests that run dozens of gits take about 0.5 s on Linux and 2 to 8 s on a busy Windows
    // runner, where starting a process is slow. vitest's default is 5 s.
    ...(process.platform === 'win32' ? { testTimeout: 30_000, hookTimeout: 30_000 } : {}),
    // A poll ends as soon as it holds, so a long limit only costs time in a failure.
    expect: { poll: { timeout: 10_000 } },
    // Git for Windows turns core.autocrlf on, so the temp repos of tests would check out CRLF where
    // they wrote LF. Every git a test starts reads this from its environment. Code that must cope
    // with CRLF checkouts has tests that write CRLF themselves (tests/worktree-setup.test.ts).
    env: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.autocrlf', GIT_CONFIG_VALUE_0: 'false' },
    // relay/ runs its own vitest with its own dependencies; protocol/ts/** is picked up here.
    exclude: [...configDefaults.exclude, '.claude/**', 'out/**', 'dist/**', 'relay/**', 'ios/**']
  }
})
