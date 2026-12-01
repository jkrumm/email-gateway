import { describe, expect, test } from 'bun:test'
import { messageIds, referencesHeader, threadingHeaders } from './message-ids'

describe('message ids', () => {
  test('reads a folded References header', () => {
    const headers = Buffer.from('References: <a@x.de>\r\n <b@x.de>\r\n\r\n')
    expect(referencesHeader(headers)).toEqual(['a@x.de', 'b@x.de'])
    expect(referencesHeader(undefined)).toEqual([])
  })

  test('accepts a bare id, ignores free text', () => {
    expect(messageIds('a@x.de')).toEqual(['a@x.de'])
    expect(messageIds('your mail of Tuesday')).toEqual([])
  })

  test('omits what a message does not carry', () => {
    expect(threadingHeaders({ messageId: '<a@x>', references: [] })).toEqual({ messageId: 'a@x' })
  })
})
