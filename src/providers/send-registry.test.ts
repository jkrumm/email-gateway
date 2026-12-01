import { describe, expect, test } from 'bun:test'
import { createServer, type Socket } from 'node:net'
import { createSesSendProvider } from './ses/send'
import { createSesClient, sendProvider, sendProviderByName } from './send-registry'

describe('send registry', () => {
  test('sendProvider is the one SES provider', () => {
    expect(sendProvider().id).toBe('ses')
    expect(sendProvider()).toBe(sendProvider())
  })

  test('resolves ses by name', () => {
    expect(sendProviderByName('ses')).toBe(sendProvider())
  })

  test('an unknown name, such as a legacy resend row, is null', () => {
    expect(sendProviderByName('resend')).toBeNull()
  })
})

// A server that reads the request and then goes quiet, as a hung SES would.
async function hungServer(reply: string) {
  const sockets: Socket[] = []
  const server = createServer((socket) => {
    sockets.push(socket)
    socket.on('error', () => {})
    socket.once('data', () => socket.write(reply))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as { port: number }
  return {
    endpoint: `http://127.0.0.1:${port}`,
    close: () => {
      for (const socket of sockets) socket.destroy()
      server.close()
    },
  }
}

describe('SES request limits', () => {
  for (const [name, reply] of [
    ['no response at all', ''],
    ['a response body that stops', 'HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\n{'],
  ] as const) {
    test(`a send fails with a TimeoutError on ${name}`, async () => {
      const server = await hungServer(reply)
      const client = await createSesClient({
        region: 'eu-central-1',
        endpoint: server.endpoint,
        credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
        maxAttempts: 1,
        limits: { connectionTimeout: 200, requestTimeout: 200, socketTimeout: 200 },
      })
      const provider = createSesSendProvider({ client, configurationSetName: 'test' })

      try {
        await expect(
          provider.send({
            from: 'a@example.com',
            to: 'b@example.com',
            subject: 's',
            html: '<p>t</p>',
            text: 't',
          }),
        ).rejects.toMatchObject({ name: 'TimeoutError' })
      } finally {
        client.destroy()
        server.close()
      }
    })
  }
})
