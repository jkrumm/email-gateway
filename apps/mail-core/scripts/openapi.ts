/** Rewrites apps/mail-core/openapi.json from the routes. */
import { checkContract } from 'basalt-server/elysia'
import { OPENAPI_INFO } from '../src/http/openapi.ts'
import { contractApp, OPENAPI_FILE } from '../test/support/contract.ts'

const problems = await checkContract({
  app: contractApp(),
  file: OPENAPI_FILE,
  write: true,
  ...OPENAPI_INFO,
})
if (problems.length > 0) {
  console.error(problems.join('\n'))
  process.exitCode = 1
}
