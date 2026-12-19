import { createServerFn } from '@tanstack/react-start'
import { generateJwt } from '@coinbase/cdp-sdk/auth'

const CDP_HOST = 'api.developer.coinbase.com'
const CDP_PATH = '/onramp/v1/token'

export type CoinbaseSessionToken = {
  token: string
}

export const getCoinbaseSessionToken = createServerFn({ method: 'POST' })
  .inputValidator((input: unknown): { account: string } => {
    if (
      typeof input !== 'object' ||
      input === null ||
      typeof (input as { account?: unknown }).account !== 'string'
    ) {
      throw new Error('account is required')
    }
    const account = (input as { account: string }).account
    if (account.length !== 58) {
      throw new Error('account must be a 58-char Algorand address')
    }
    return { account }
  })
  .handler(async ({ data }): Promise<CoinbaseSessionToken> => {
    const apiKeyId = process.env.COINBASE_CDP_API_KEY_ID
    const apiKeySecret = process.env.COINBASE_CDP_API_KEY_SECRET
    if (!apiKeyId || !apiKeySecret) {
      throw new Error(
        'Coinbase CDP credentials missing — set COINBASE_CDP_API_KEY_ID and COINBASE_CDP_API_KEY_SECRET in .env.local',
      )
    }

    const jwt = await generateJwt({
      apiKeyId,
      apiKeySecret,
      requestMethod: 'POST',
      requestHost: CDP_HOST,
      requestPath: CDP_PATH,
      expiresIn: 120,
    })

    const res = await fetch(`https://${CDP_HOST}${CDP_PATH}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${jwt}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        addresses: [{ address: data.account, blockchains: ['algorand'] }],
        assets: ['ALGO'],
      }),
    })

    if (!res.ok) {
      const body = await res.text()
      throw new Error(`Coinbase token request failed: ${res.status} ${res.statusText} — ${body}`)
    }

    const json = (await res.json()) as { token?: string }
    if (!json.token) {
      throw new Error('Coinbase response missing token')
    }
    return { token: json.token }
  })
