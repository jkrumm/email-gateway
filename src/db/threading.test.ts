import { describe, expect, test } from 'bun:test'
import { createMailFixture } from '../test/mail-fixture'

function threadKeys(fixture: ReturnType<typeof createMailFixture>, ...keys: string[]) {
  return keys.map((key) => fixture.messages.getMessage(key)!.threadKey)
}

describe('threading by headers', () => {
  test('a Proton reply joins its thread', () => {
    const fixture = createMailFixture()
    fixture.add({ key: 'original', messageId: 'a@ing.de' })
    fixture.add({
      key: 'reply',
      messageId: 'b@me',
      inReplyTo: 'a@ing.de',
      references: ['a@ing.de'],
    })

    const [original, reply] = threadKeys(fixture, 'original', 'reply')
    expect(original).toStartWith('mid:')
    expect(reply).toBe(original!)
  })

  test('order does not matter, and a connecting message merges two threads', () => {
    const fixture = createMailFixture()
    // Newest first, as sync ingests; the middle message arrives last.
    fixture.add({ key: 'third', messageId: 'c@x', inReplyTo: 'b@x' })
    fixture.add({ key: 'first', messageId: 'a@x' })
    const before = threadKeys(fixture, 'third', 'first')
    expect(before[0]).not.toBe(before[1]!)

    fixture.add({ key: 'second', messageId: 'b@x', inReplyTo: 'a@x' })

    expect(new Set(threadKeys(fixture, 'first', 'second', 'third')).size).toBe(1)
  })

  test('two replies to an unseen parent are one thread', () => {
    const fixture = createMailFixture()
    fixture.add({ key: 'one', messageId: 'b@x', references: ['root@x'] })
    fixture.add({ key: 'two', messageId: 'c@x', references: ['root@x'] })
    const [one, two] = threadKeys(fixture, 'one', 'two')
    expect(two).toBe(one!)
  })

  test('a re-sight without headers keeps the derived thread, and a provider id is kept', () => {
    const fixture = createMailFixture()
    fixture.add({ key: 'one', messageId: 'a@x' })
    const [derived] = threadKeys(fixture, 'one')
    const row = fixture.messages.getMessage('one')!
    fixture.messages.upsertMessage({ ...row, threadKey: null })
    expect(threadKeys(fixture, 'one')).toEqual([derived!])

    fixture.messages.upsertMessage({ ...row, key: 'gmail', threadKey: '123456' })
    fixture.messages.linkThread('gmail', { messageId: 'a@x' })
    expect(threadKeys(fixture, 'gmail', 'one')).toEqual(['123456', derived!])
  })
})
