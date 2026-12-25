import { describe, expect, test } from 'bun:test'
import { render } from '@react-email/render'
import SySerendipityRequestMail, { type SySerendipityRequestProps } from './request-receiver-mail'
import { buildRequestSubject } from './request-subject'

const props = SySerendipityRequestMail.PreviewProps

async function html(overrides: Partial<SySerendipityRequestProps>) {
  return render(<SySerendipityRequestMail {...props} {...overrides} />)
}

describe('SySerendipityRequestMail dates', () => {
  test('toDateString values render as long dates and in the preview text', async () => {
    const out = await html({
      arrivalDate: 'Sat Jun 12 2027',
      departureDate: 'Sat Jun 19 2027',
    })
    expect(out).toContain('12 June 2027')
    expect(out).toContain('19 June 2027')
    expect(out).toContain('12–19 Jun 2027')
  })

  test('ISO values render the same way', async () => {
    const out = await html({
      arrivalDate: '2027-06-12',
      departureDate: '2027-06-19',
    })
    expect(out).toContain('12 June 2027')
    expect(out).toContain('12–19 Jun 2027')
  })

  test('unparseable values fall back to the raw string', async () => {
    const out = await html({
      arrivalDate: 'next summer',
      departureDate: 'Sat Foo 12 2027',
    })
    expect(out).toContain('next summer')
    expect(out).toContain('Sat Foo 12 2027')
  })
})

describe('SySerendipityRequestMail preview dates', () => {
  test.each([
    ['arrival only', 'Sat Jun 12 2027', null, 'from 12 Jun 2027'],
    ['departure only', null, 'Sat Jun 19 2027', 'until 19 Jun 2027'],
    ['one unreadable date', 'next summer', 'Sat Jun 19 2027', 'until 19 Jun 2027'],
    ['one day', 'Sat Jun 12 2027', 'Sat Jun 12 2027', '12 Jun 2027'],
  ])('%s: the preview names the range of the subject', async (_, arrival, departure, range) => {
    const dates = { arrivalDate: arrival, departureDate: departure }
    expect(buildRequestSubject({ ...props, ...dates })).toEndWith(`· ${range}`)
    expect(await html(dates)).toContain(`${props.destination} · ${range}<`)
  })
})
