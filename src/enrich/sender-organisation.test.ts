import { describe, expect, test } from 'bun:test'
import { organisationOf, senderOrganisation } from './sender-organisation'

describe('organisationOf', () => {
  test.each([
    ['service@ing.de', 'ing.de'],
    ['No-Reply@Mail.ING.de', 'ing.de'],
    ['desk@bookings.example.co.uk', 'example.co.uk'],
    // A private mail provider's domain says nothing: the address is the party.
    ['jane@gmail.com', 'jane@gmail.com'],
  ])('%s -> %s', (address, expected) => {
    expect(organisationOf(address)).toBe(expected)
  })

  test('no address, no organisation', () => {
    expect(organisationOf(null)).toBeNull()
    expect(organisationOf('not an address')).toBeNull()
  })

  test('mail the owner wrote counts for its recipient', () => {
    expect(
      senderOrganisation({
        fromAddress: 'hello@example.com',
        toAddresses: ['advisor@ing.de'],
        ownAddress: 'hello@example.com',
      }),
    ).toBe('ing.de')
  })
})
