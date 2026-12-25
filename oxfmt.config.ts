import base from 'basalt-config/oxfmt.json' with { type: 'json' }

export default {
  ...base,
  ignorePatterns: [
    'client/dist',
    'client/src/routeTree.gen.ts',
    'client/src/tokens.css',
    'client/src/basalt.tokens.css',
    '.basalt/**',
    '.claude/**',
    // Plan rows are written by `factory plan`, which quotes its own way and commits with [skip ci].
    'docs/plan/**/*.yaml',
    '.oxlintrc.basalt.json',
    '.stylelintrc.basalt.json',
    'bun.lock',
    'node_modules',
  ],
}
