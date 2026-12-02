import base from 'basalt-config/oxfmt.json' with { type: 'json' }

export default {
  ...base,
  // apps/mail-core/openapi.json is written by the contract check byte for byte; a reformat would fail it.
  ignorePatterns: [
    'client/dist',
    'client/src/routeTree.gen.ts',
    'bun.lock',
    'node_modules',
    'apps/mail-core/openapi.json',
    'apps/mail-core/coverage',
  ],
}
