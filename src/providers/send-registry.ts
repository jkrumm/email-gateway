import type { SESv2Client, SESv2ClientConfig } from '@aws-sdk/client-sesv2'
import { env } from '../env'
import { createSesSendProvider } from './ses/send'
import type { SendProvider } from './send-port'

// Composition root for the one SendProvider (SES): built once, lazily, from
// the process-wide env.
let built: SendProvider | undefined
let lazyClient: Pick<SESv2Client, 'send'> | undefined

// A request that gets no answer would otherwise never end, and the send lane
// runs one job at a time: one hung socket would stall all mail. Each limit
// fails the attempt with a TimeoutError; the SDK retries it (3 attempts) and
// then the job ladder does. requestTimeout covers the wait for the response,
// socketTimeout a response body that stops arriving.
export const SES_REQUEST_LIMITS = {
  connectionTimeout: 5_000,
  requestTimeout: 10_000,
  socketTimeout: 10_000,
}

function sesRequestHandler(
  limits: typeof SES_REQUEST_LIMITS = SES_REQUEST_LIMITS,
): SESv2ClientConfig['requestHandler'] {
  // Without throwOnRequestTimeout the SDK only warns and keeps waiting.
  return { ...limits, throwOnRequestTimeout: true }
}

// The one way a SESv2Client is built, so the tests exercise the limits
// production runs with. The SDK is imported here, not at boot.
export async function createSesClient({
  limits,
  ...config
}: SESv2ClientConfig & { limits?: typeof SES_REQUEST_LIMITS }): Promise<SESv2Client> {
  const { SESv2Client } = await import('@aws-sdk/client-sesv2')
  return new SESv2Client({ ...config, requestHandler: sesRequestHandler(limits) })
}

// The one SESv2 client shape in the process, shared by the send provider and
// the SES account/suppression readers (src/jobs/ses-account.ts,
// src/api/plugin.ts). The SDK is imported, and the client constructed, on the
// first send() — not at boot. Explicit credentials only — no ambient AWS
// credential chain.
export function sesClient(): Pick<SESv2Client, 'send'> {
  if (lazyClient) return lazyClient

  let client: SESv2Client | undefined
  lazyClient = {
    send: async (command: Parameters<SESv2Client['send']>[0]) => {
      if (!client) {
        client = await createSesClient({
          region: env.SES_REGION,
          credentials: {
            accessKeyId: env.SES_ACCESS_KEY_ID,
            secretAccessKey: env.SES_SECRET_ACCESS_KEY,
          },
        })
      }
      return client.send(command)
    },
  } as Pick<SESv2Client, 'send'>
  return lazyClient
}

export function sendProvider(): SendProvider {
  if (built) return built

  built = createSesSendProvider({
    client: sesClient(),
    configurationSetName: env.SES_CONFIGURATION_SET,
  })
  return built
}

// Null for a name no provider is registered under (e.g. a send_log row
// written by a build that knew a provider this one does not).
export function sendProviderByName(name: string): SendProvider | null {
  if (name !== 'ses') return null
  return sendProvider()
}
