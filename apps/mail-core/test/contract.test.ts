/** The routes against the committed OpenAPI document. `bun scripts/openapi.ts` rewrites it. */
import { checkContract } from 'basalt-server/elysia'
import { expect, test } from 'bun:test'
import { OPENAPI_INFO } from '../src/http/openapi.ts'
import { contractApp, OPENAPI_FILE } from './support/contract.ts'

test('the routes match openapi.json', async () => {
  const problems = await checkContract({ app: contractApp(), file: OPENAPI_FILE, ...OPENAPI_INFO })
  expect(problems).toEqual([])
})
