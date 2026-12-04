// Run through secrets-run on the mail-core host. Never print response bodies or request URLs.
const token = process.env.MAIL_CORE_TOKEN_VERIFY
const origin = 'http://127.0.0.1:7742'
let provider = 'mail-core'
let step = 'load verify key'

async function request(name, path, method = 'GET', body) {
  step = name
  let response
  try {
    response = await fetch(origin + path, {
      method,
      redirect: 'error',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  } catch {
    throw new Error('transport failure')
  }
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  try {
    return await response.json()
  } catch {
    throw new Error(`HTTP ${response.status}, invalid JSON`)
  }
}

function expect(condition, detail) {
  if (!condition) throw new Error(`HTTP 200, ${detail}`)
}

function report(error) {
  const detail = error instanceof TypeError ? 'unexpected response shape' : error.message
  console.error(`verify-writes: ${provider}: ${step}: ${detail}`)
}

async function unwind(work, cleanup) {
  let failed = false
  try {
    await work()
  } catch (error) {
    failed = true
    report(error)
  }
  try {
    await cleanup()
  } catch (error) {
    if (!failed) throw error
    report(error)
  }
  if (failed) process.exit(1)
}

try {
  if (!token) throw new Error('MAIL_CORE_TOKEN_VERIFY is not configured')
  const health = await request('check deployed version', '/health')
  expect(
    health.status === 'ok' && health.version === process.argv[2],
    'unexpected deployed version',
  )
  const subject = `gw verify ${health.version}`
  const { accounts } = await request('list accounts', '/accounts')

  for (provider of ['proton', 'gmail']) {
    step = 'select account'
    const account = accounts.find((entry) => entry.provider === provider)
    expect(account, 'no account for provider')
    const inbox = account.transport === 'gmail_api' ? { label: 'INBOX' } : { folder: 'INBOX' }
    const query = new URLSearchParams({ account: account.id, ...inbox, limit: '1' })
    const { messages } = await request('find newest INBOX message', `/search?${query}`)
    const message = messages[0]
    expect(message, 'INBOX is empty')
    expect(message.account === account.address, 'INBOX result is from another account')
    expect(
      !message.labels.includes(provider === 'proton' ? 'Labels/gw-verify' : 'gw/verify'),
      'verify label already attached',
    )

    const content = { to: [account.address], subject, body: 'Live write check; do not send.' }
    const { draft } = await request('create draft', '/drafts', 'POST', {
      ...content,
      account: account.id,
    })
    const path = `/drafts/${draft.id}`
    await unwind(
      async () => {
        const shown = await request('show draft', path)
        expect(
          shown.state === 'active' && shown.createdBy === 'verify',
          'unexpected draft state or actor',
        )
        const updated = await request('update draft', path, 'PUT', {
          ...content,
          body: 'Updated live write check; do not send.',
        })
        expect(
          !updated.previousRemains,
          'old draft remains on provider; only the latest version can be discarded through the API',
        )
        expect(updated.draft.version > shown.version, 'draft version did not advance')
      },
      async () => {
        const discarded = await request('discard draft', `${path}/discard`, 'POST')
        expect(discarded.draft.state === 'discarded', 'draft not discarded')
      },
    )

    const labels = `/messages/${message.id}/labels`
    await unwind(
      async () => {
        const result = await request('add label', labels, 'POST', { add: ['verify'] })
        expect(result.added.includes('verify'), 'verify label not added')
      },
      async () => {
        const result = await request('remove label', labels, 'POST', { remove: ['verify'] })
        expect(result.removed.includes('verify'), 'verify label not removed')
      },
    )
    console.log(
      `verify-writes: ${provider}: draft created, shown, updated and discarded; label added and removed`,
    )
  }

  provider = 'google-calendar'
  const now = Date.now()
  const iso = (minutes) => new Date(now + minutes * 60_000).toISOString()
  const events = '/api/calendar/events'
  const window = new URLSearchParams({ from: iso(0), to: iso(7 * 24 * 60) })
  await request('list one week', `${events}?${window}`)
  const { event } = await request('create event', events, 'POST', {
    title: subject,
    start: iso(10),
    end: iso(15),
    sendUpdates: 'none',
  })
  const deleted = await request(
    'delete event',
    `${events}/${encodeURIComponent(event.calendarId)}/${encodeURIComponent(event.id)}`,
    'DELETE',
  )
  expect(deleted.ok === true, 'event not deleted')
  console.log(`verify-writes: ${provider}: week listed; event created and deleted without invites`)
  console.log(`verify-writes: passed on ${health.version}`)
} catch (error) {
  report(error)
  process.exitCode = 1
}
