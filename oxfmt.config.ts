import base from 'basalt-config/oxfmt.json' with { type: 'json' }

export default {
  ...base,
  ignorePatterns: ['client/dist', 'client/src/routeTree.gen.ts', 'bun.lock', 'node_modules'],
}
