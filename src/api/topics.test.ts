import { describe, expect, test } from 'bun:test'
import { createJobQueue } from '../db/jobs'
import { createMailFixture } from '../test/mail-fixture'
import { createApiRoutes } from './plugin'

const API_KEY = 'test-api-key-0123456789'
const READ_KEY = 'test-argo-read-key-0123456789-abcdef'

// The parts of the responses these tests read.
interface Payload {
  rows: { title: string; state: string }[]
  nextCursor: string | null
  topic: { messageCount: number; accounts: string[] }
  source: unknown
  messages: unknown[]
  paths: Record<string, unknown>
}

function setup() {
  const fixture = createMailFixture()
  const jobs = createJobQueue({ db: fixture.db, claimedBy: 'test:1' })
  const app = createApiRoutes({
    apiKey: API_KEY,
    topicReadKey: READ_KEY,
    db: fixture.db,
    messages: fixture.messages,
    accounts: fixture.accounts,
    topics: fixture.topics,
    jobs,
    providerFor: () => null,
  })

  function file(key: string, topicId: string | null = null): string {
    return fixture.topics.assign({
      key,
      topicId,
      organisation: 'ing.de',
      title: key,
      summary: `About ${key}`,
    })
  }

  async function call(
    path: string,
    { key = API_KEY, body }: { key?: string | null; body?: unknown } = {},
  ) {
    const response = await app.handle(
      new Request(`http://localhost/api${path}`, {
        method: body ? 'POST' : 'GET',
        headers: {
          ...(key ? { authorization: `Bearer ${key}` } : {}),
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
    )
    return { status: response.status, json: (await response.json()) as Payload }
  }

  return { ...fixture, jobs, file, call }
}

describe('GET /api/topics', () => {
  test('401 without the bearer, 200 with it', async () => {
    const { add, file, call } = setup()
    add({ key: 'credit' })
    const id = file('credit')

    for (const path of ['/topics', `/topics/${id}`]) {
      expect((await call(path, { key: null })).status).toBe(401)
      expect((await call(path, { key: 'wrong-key-0123456789' })).status).toBe(401)
      expect((await call(path)).status).toBe(200)
    }
  })

  test('the read key opens the two topic reads and nothing else', async () => {
    const { add, file, call } = setup()
    add({ key: 'credit' })
    const id = file('credit')

    expect((await call('/topics', { key: READ_KEY })).status).toBe(200)
    expect((await call(`/topics/${id}`, { key: READ_KEY })).status).toBe(200)
    expect((await call('/messages', { key: READ_KEY })).status).toBe(401)
    expect((await call('/openapi/json', { key: READ_KEY })).status).toBe(401)
    expect(
      (await call(`/topics/${id}/merge`, { key: READ_KEY, body: { topicIds: [id] } })).status,
    ).toBe(401)
  })

  test('a newsletter is hidden by default and shown on request', async () => {
    const { add, file, call } = setup()
    add({ key: 'newsletter', category: 'newsletter' })
    add({ key: 'contract', category: 'invoice', priority: 'high', actionRequired: true })
    add({ key: 'friend', category: 'personal', daysAgo: 2 })
    for (const key of ['newsletter', 'contract', 'friend']) file(key)

    const titles = async (query: string) =>
      (await call(`/topics${query}`)).json.rows.map((row) => row.title)

    expect(await titles('')).toEqual(['contract', 'friend'])
    expect(await titles('?min_importance=0')).toEqual(['contract', 'friend', 'newsletter'])
    expect(await titles('?min_importance=4')).toEqual(['contract'])
    expect(await titles('?needs_me=1')).toEqual(['contract'])
    expect(await titles('?category=personal')).toEqual(['friend'])
    expect(await titles('?account=gmail:nobody@example.com')).toEqual([])
  })

  test('a closed topic ranks below the open ones, and the cursor walks all of them', async () => {
    const { add, file, call } = setup()
    add({ key: 'closed', category: 'personal', priority: 'high', daysAgo: 70 })
    add({ key: 'low', category: 'other', daysAgo: 1 })
    add({ key: 'high', category: 'personal', daysAgo: 5 })
    for (const key of ['closed', 'low', 'high']) file(key)

    const seen: string[] = []
    let cursor = ''
    for (let page = 0; page < 3; page++) {
      const { json } = await call(`/topics?limit=1${cursor}`)
      seen.push(`${json.rows[0]!.title}:${json.rows[0]!.state}`)
      cursor = `&cursor=${json.nextCursor}`
    }

    expect(seen).toEqual(['high:open', 'low:open', 'closed:closed'])
    expect((await call('/topics?cursor=nonsense')).status).toBe(400)
  })

  test('detail lists the messages oldest first with their summaries', async () => {
    const { add, file, call } = setup()
    add({ key: 'second', daysAgo: 1 })
    add({ key: 'first', daysAgo: 9 })
    const id = file('second')
    file('first', id)

    const { json } = await call(`/topics/${id}`)

    expect(json.topic).toMatchObject({ messageCount: 2, accounts: ['proton:hello@example.com'] })
    expect(json.messages).toMatchObject([
      { key: 'first', summary: 'Summary of first', importance: 1 },
      { key: 'second' },
    ])
    expect((await call('/topics/unknown')).status).toBe(404)
  })

  test('the OpenAPI document lists the topic routes', async () => {
    const { call } = setup()

    const { status, json } = await call('/openapi/json')

    expect(status).toBe(200)
    const paths = Object.keys(json.paths)
    expect(paths).toContain('/api/topics/')
    expect(paths).toContain('/api/topics/{id}')
    expect(paths).toContain('/api/topics/{id}/merge')
    expect(paths).toContain('/api/topics/{id}/split')
    expect((await call('/openapi/json', { key: null })).status).toBe(401)
  })
})

describe('corrections', () => {
  test('merge moves every message into one topic and queues its summary', async () => {
    const { add, file, call, jobs, topics } = setup()
    add({ key: 'a' })
    add({ key: 'b' })
    const target = file('a')
    const source = file('b')

    const { status, json } = await call(`/topics/${target}/merge`, {
      body: { topicIds: [source] },
    })

    expect(status).toBe(200)
    expect(json.topic.messageCount).toBe(2)
    expect(topics.getTopic(source)).toBeNull()
    expect(jobs.claimNext({ kinds: ['topic_summary'] })?.payload).toEqual({ id: target })
    expect(
      (await call(`/topics/${target}/merge`, { body: { topicIds: ['unknown'] } })).status,
    ).toBe(404)
  })

  test('split moves the named messages into their own topic', async () => {
    const { add, file, call } = setup()
    add({ key: 'a', daysAgo: 2 })
    add({ key: 'b', daysAgo: 1 })
    const id = file('a')
    file('b', id)

    const split = (messageKeys: string[]) =>
      call(`/topics/${id}/split`, { body: { messageKeys, title: 'Card' } })

    // Not a member, or nothing left behind.
    expect((await split(['zzz'])).status).toBe(400)
    expect((await split(['a', 'b'])).status).toBe(400)

    const { status, json } = await split(['b'])
    expect(status).toBe(200)
    expect(json.topic).toMatchObject({ title: 'Card', messageCount: 1 })
    expect(json.source).toMatchObject({ id, messageCount: 1 })
  })
})
