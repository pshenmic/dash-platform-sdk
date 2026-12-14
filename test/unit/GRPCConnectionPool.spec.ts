import GRPCConnectionPool from '../../src/grpcConnectionPool.js'
import { DashPlatformSDK } from '../../src/DashPlatformSDK.js'

let mockQuorumsInfoCalls = 0

jest.mock('@protobuf-ts/grpcweb-transport', () => ({
  GrpcWebFetchTransport: class {
    options: { baseUrl: string, abort?: AbortSignal, fetch: typeof globalThis.fetch }

    constructor (options: { baseUrl: string, abort?: AbortSignal, fetch: typeof globalThis.fetch }) {
      this.options = options
    }
  }
}))

jest.mock('../../proto/generated/platform.client.js', () => ({
  PlatformClient: class {
    url: string
    fetch: typeof globalThis.fetch
    signal?: AbortSignal

    constructor (transport: { options: { baseUrl: string, abort?: AbortSignal, fetch: typeof globalThis.fetch } }) {
      this.url = transport.options.baseUrl
      this.fetch = transport.options.fetch
      this.signal = transport.options.abort
    }

    async getCurrentQuorumsInfo (): Promise<{ response: Record<string, unknown> }> {
      mockQuorumsInfoCalls++

      return {
        response: {
          version: {
            oneofKind: 'v0',
            v0: {
              quorumHashes: [],
              currentQuorumHash: new Uint8Array(),
              validatorSets: [{
                quorumHash: new Uint8Array(),
                coreHeight: 1,
                members: [
                  { proTxHash: new Uint8Array(), nodeIp: '10.0.0.9', isBanned: false },
                  { proTxHash: new Uint8Array(), nodeIp: '10.0.0.10', isBanned: false }
                ],
                thresholdPublicKey: new Uint8Array()
              }],
              lastBlockProposer: new Uint8Array()
            }
          }
        }
      }
    }

    async getStatus (): Promise<{ response: Record<string, unknown> }> {
      await this.fetch(`${this.url}/org.dash.platform.dapi.v0.Platform/getStatus`)

      return {
        response: {
          version: {
            oneofKind: 'v0',
            v0: {
              version: { protocol: { drive: { current: 14 } } },
              chain: { catchingUp: false },
              time: { local: BigInt(Math.floor(Date.now() / 1000)), block: BigInt(Date.now() - 1000) }
            }
          }
        }
      }
    }
  }
}))

interface MockClient {
  url: string
  fetch: typeof globalThis.fetch
  signal?: AbortSignal
}

const NODE_A = 'https://10.0.0.1:1443'
const NODE_B = 'https://10.0.0.2:1443'

const TESTNET_SEED_A = 'https://153.80.206.232:1443'

const METHOD_PATH = '/org.dash.platform.dapi.v0.Platform/getStatus'
const BROADCAST_PATH = '/org.dash.platform.dapi.v0.Platform/broadcastStateTransition'
const STREAM_PATH = '/org.dash.platform.dapi.v0.Platform/subscribeToBlockHeadersWithChainLocks'
const LONG_POLL_PATH = '/org.dash.platform.dapi.v0.Platform/waitForStateTransitionResult'

const OK_RESPONSE = { ok: true, status: 200, headers: new Headers() } as unknown as Response

const rateLimitedResponse = (headers: Record<string, string> = {}, body?: { cancel: () => Promise<void> }): Response => ({
  ok: false,
  status: 429,
  headers: new Headers(headers),
  body
}) as unknown as Response

const quotaResponse = (limit: number, remaining: number, reset: number): Response => ({
  ok: true,
  status: 200,
  headers: new Headers({ 'ratelimit-limit': String(limit), 'ratelimit-remaining': String(remaining), 'ratelimit-reset': String(reset) })
}) as unknown as Response

const waitFor = async (condition: () => boolean): Promise<void> => {
  for (let i = 0; i < 100; i++) {
    if (condition()) {
      return
    }

    await new Promise(resolve => setImmediate(resolve))
  }

  throw new Error('Condition was not met')
}

const abortError = (): Error => Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })

const connectError = (): TypeError =>
  Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }) })

const hangingFetch = (fetchSpy: jest.SpiedFunction<typeof globalThis.fetch>): void => {
  fetchSpy.mockImplementation(async (_url, init) => await new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(abortError()))
  }))
}

describe('GRPCConnectionPool', () => {
  let fetchSpy: jest.SpiedFunction<typeof globalThis.fetch>

  beforeEach(() => {
    fetchSpy = jest.spyOn(globalThis, 'fetch')
    mockQuorumsInfoCalls = 0
  })

  afterEach(() => {
    jest.restoreAllMocks()
    jest.useRealTimers()
  })

  describe('getClient', () => {
    it('should round-robin over the nodes', async () => {
      const pool = new GRPCConnectionPool('testnet', { dapiUrl: [NODE_A, NODE_B] })

      const urls: string[] = []
      for (let i = 0; i < 4; i++) {
        urls.push((await pool.getClient() as unknown as MockClient).url)
      }

      expect(urls).toEqual([NODE_A, NODE_B, NODE_A, NODE_B])
    })

    it('should pass the abort controller to the client', async () => {
      const pool = new GRPCConnectionPool('testnet', { dapiUrl: NODE_A })
      const abortController = new AbortController()

      const client = await pool.getClient(abortController) as unknown as MockClient

      expect(client.signal).toBe(abortController.signal)
    })
  })

  describe('seed bootstrap', () => {
    it('should resolve immediately with the primary seed and healthcheck in the background', async () => {
      let release: () => void = () => {}
      const gate = new Promise<Response>(resolve => { release = () => resolve(OK_RESPONSE) })
      fetchSpy.mockImplementation(async () => await gate)

      const pool = new GRPCConnectionPool('testnet')
      await pool.getClient()

      // no waiting for a healthcheck: the first request can start right away
      expect(pool.dapiUrls).toEqual([TESTNET_SEED_A])
      expect(fetchSpy).toHaveBeenCalled()

      release()
      await waitFor(() => pool.dapiUrls.length >= 2)
      expect(pool.dapiUrls[0]).toBe(TESTNET_SEED_A)
    })

    it('should promote a fallback seed when the active node is banned', async () => {
      let release: () => void = () => {}
      const gate = new Promise<Response>(resolve => { release = () => resolve(OK_RESPONSE) })
      fetchSpy.mockImplementation(async () => await gate)

      const pool = new GRPCConnectionPool('testnet')
      const client = await pool.getClient()

      expect(pool.dapiUrls).toEqual([TESTNET_SEED_A])

      pool.banNode(client)

      const next = await pool.getClient() as unknown as MockClient

      expect(next.url).not.toBe(TESTNET_SEED_A)
      expect(pool.dapiUrls).toContain(next.url)

      release()
      await new Promise(resolve => setImmediate(resolve))
    })
  })

  describe('fetch retries', () => {
    it('should retry a failed request on the next node and ban the failed one', async () => {
      const pool = new GRPCConnectionPool('testnet', { dapiUrl: [NODE_A, NODE_B] })
      const client = await pool.getClient() as unknown as MockClient

      fetchSpy
        .mockRejectedValueOnce(connectError())
        .mockResolvedValueOnce(OK_RESPONSE)

      const response = await client.fetch(`${NODE_A}${METHOD_PATH}`, { method: 'POST' })

      expect(response).toBe(OK_RESPONSE)
      expect(fetchSpy.mock.calls.map(([url]) => url)).toEqual([`${NODE_A}${METHOD_PATH}`, `${NODE_B}${METHOD_PATH}`])
      expect((await pool.getClient() as unknown as MockClient).url).toBe(NODE_B)
    })

    it('should not retry abort errors', async () => {
      const pool = new GRPCConnectionPool('testnet', { dapiUrl: [NODE_A, NODE_B] })
      const client = await pool.getClient() as unknown as MockClient

      fetchSpy.mockRejectedValueOnce(abortError())

      await expect(client.fetch(`${NODE_A}${METHOD_PATH}`)).rejects.toThrow('The operation was aborted')
      expect(fetchSpy).toHaveBeenCalledTimes(1)
    })
  })

  describe('rate limit', () => {
    const expectExcludedFor = async (headers: Record<string, string>, excludeMs: number): Promise<void> => {
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000)
      const pool = new GRPCConnectionPool('testnet', { dapiUrl: [NODE_A, NODE_B] })
      const client = await pool.getClient() as unknown as MockClient

      fetchSpy
        .mockResolvedValueOnce(rateLimitedResponse(headers))
        .mockResolvedValueOnce(OK_RESPONSE)

      await client.fetch(`${NODE_A}${METHOD_PATH}`)

      now.mockReturnValue(1_000_000 + excludeMs - 1_000)
      expect((await pool.getClient() as unknown as MockClient).url).toBe(NODE_B)

      now.mockReturnValue(1_000_000 + excludeMs + 1_000)
      expect((await pool.getClient() as unknown as MockClient).url).toBe(NODE_A)
    }

    it('should retry on the next node and skip the rate limited one until the reset', async () => {
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000)
      const pool = new GRPCConnectionPool('testnet', { dapiUrl: [NODE_A, NODE_B] })
      const client = await pool.getClient() as unknown as MockClient
      const body = { cancel: jest.fn().mockResolvedValue(undefined) }

      fetchSpy
        .mockResolvedValueOnce(rateLimitedResponse({ 'ratelimit-reset': '30' }, body))
        .mockResolvedValueOnce(OK_RESPONSE)

      await expect(client.fetch(`${NODE_A}${METHOD_PATH}`)).resolves.toBe(OK_RESPONSE)
      expect(fetchSpy.mock.calls.map(([url]) => url)).toEqual([`${NODE_A}${METHOD_PATH}`, `${NODE_B}${METHOD_PATH}`])
      expect(body.cancel).toHaveBeenCalled()

      now.mockReturnValue(1_000_000 + 29_000)
      expect((await pool.getClient() as unknown as MockClient).url).toBe(NODE_B)

      now.mockReturnValue(1_000_000 + 31_000)
      expect((await pool.getClient() as unknown as MockClient).url).toBe(NODE_A)
    })

    it('should treat a grpc-status RESOURCE_EXHAUSTED response as a rate limit', async () => {
      const pool = new GRPCConnectionPool('testnet', { dapiUrl: [NODE_A, NODE_B] })
      const client = await pool.getClient() as unknown as MockClient

      fetchSpy
        .mockResolvedValueOnce({ ok: true, status: 200, headers: new Headers({ 'grpc-status': '8' }) } as unknown as Response)
        .mockResolvedValueOnce(OK_RESPONSE)

      await expect(client.fetch(`${NODE_A}${METHOD_PATH}`)).resolves.toBe(OK_RESPONSE)
      expect(fetchSpy.mock.calls.map(([url]) => url)).toEqual([`${NODE_A}${METHOD_PATH}`, `${NODE_B}${METHOD_PATH}`])
    })

    it('should exclude the node for a minute when ratelimit-reset is missing', async () => {
      await expectExcludedFor({}, 60_000)
    })

    it('should use ratelimit-reset when it is present', async () => {
      await expectExcludedFor({ 'ratelimit-reset': '12' }, 12_000)
    })

    it('should cap ratelimit-reset so a bad header cannot park the node for hours', async () => {
      await expectExcludedFor({ 'ratelimit-reset': '86400' }, 5 * 60 * 1000)
    })

    it('should ignore malformed quota headers', async () => {
      const pool = new GRPCConnectionPool('testnet', { dapiUrl: [NODE_A, NODE_B] })
      const client = await pool.getClient() as unknown as MockClient

      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ 'ratelimit-limit': 'abc', 'ratelimit-remaining': 'abc', 'ratelimit-reset': 'abc' })
      } as unknown as Response)

      await client.fetch(`${NODE_A}${METHOD_PATH}`)

      const urls = [
        (await pool.getClient() as unknown as MockClient).url,
        (await pool.getClient() as unknown as MockClient).url
      ]

      expect(urls).toEqual([NODE_B, NODE_A])
    })

    it('should return the rate limit response when there is no other node', async () => {
      const pool = new GRPCConnectionPool('testnet', { dapiUrl: NODE_A })
      const client = await pool.getClient() as unknown as MockClient
      const response = rateLimitedResponse({ 'ratelimit-reset': '30' })

      fetchSpy.mockResolvedValueOnce(response)

      await expect(client.fetch(`${NODE_A}${METHOD_PATH}`)).resolves.toBe(response)
      expect(fetchSpy).toHaveBeenCalledTimes(1)
    })

    it('should prefer nodes with more remaining quota', async () => {
      const pool = new GRPCConnectionPool('testnet', { dapiUrl: [NODE_A, NODE_B] })
      const random = jest.spyOn(Math, 'random')

      const clientA = await pool.getClient() as unknown as MockClient
      fetchSpy.mockResolvedValueOnce(quotaResponse(150, 150, 30))
      await clientA.fetch(`${NODE_A}${METHOD_PATH}`)

      random.mockReturnValueOnce(0.99)
      const clientB = await pool.getClient() as unknown as MockClient
      fetchSpy.mockResolvedValueOnce(quotaResponse(150, 0, 30))
      await clientB.fetch(`${NODE_B}${METHOD_PATH}`)

      random.mockReturnValue(0)
      expect((await pool.getClient() as unknown as MockClient).url).toBe(NODE_A)
      expect((await pool.getClient() as unknown as MockClient).url).toBe(NODE_A)
    })

    it('should randomize between nodes with the same quota', async () => {
      const pool = new GRPCConnectionPool('testnet', { dapiUrl: [NODE_A, NODE_B] })
      const random = jest.spyOn(Math, 'random')

      const clientA = await pool.getClient() as unknown as MockClient
      fetchSpy.mockResolvedValueOnce(quotaResponse(150, 150, 30))
      await clientA.fetch(`${NODE_A}${METHOD_PATH}`)

      random.mockReturnValueOnce(0.99)
      const clientB = await pool.getClient() as unknown as MockClient
      fetchSpy.mockResolvedValueOnce(quotaResponse(150, 150, 30))
      await clientB.fetch(`${NODE_B}${METHOD_PATH}`)

      random.mockReturnValue(0)
      expect((await pool.getClient() as unknown as MockClient).url).toBe(NODE_A)

      random.mockReturnValue(0.99)
      expect((await pool.getClient() as unknown as MockClient).url).toBe(NODE_B)
    })
  })

  describe('validator discovery', () => {
    it('should replace the seeds with validators and refresh only on use', async () => {
      jest.useFakeTimers()

      try {
        fetchSpy.mockResolvedValue(OK_RESPONSE)

        const pool = new GRPCConnectionPool('testnet')
        const client = await pool.getClient() as unknown as MockClient

        await client.fetch(`${TESTNET_SEED_A}${METHOD_PATH}`)

        await jest.advanceTimersByTimeAsync(2_500)

        expect([...pool.dapiUrls].sort()).toEqual(['https://10.0.0.10:1443', 'https://10.0.0.9:1443'])

        const afterFirstDiscovery = mockQuorumsInfoCalls

        expect(afterFirstDiscovery).toBeGreaterThan(0)

        await jest.advanceTimersByTimeAsync(10 * 60 * 1000)

        expect(mockQuorumsInfoCalls).toBe(afterFirstDiscovery)

        await client.fetch(`${TESTNET_SEED_A}${METHOD_PATH}`)
        await jest.advanceTimersByTimeAsync(0)

        expect(mockQuorumsInfoCalls).toBeGreaterThan(afterFirstDiscovery)
      } finally {
        jest.useRealTimers()
      }
    }, 2000)
  })

  describe('request deadline', () => {
    it('should abort a silent node after requestTimeout and retry on the next node', async () => {
      const pool = new GRPCConnectionPool('testnet', { dapiUrl: [NODE_A, NODE_B], requestTimeout: 30 })
      const client = await pool.getClient() as unknown as MockClient

      fetchSpy.mockImplementation(async (url, init) => {
        if (String(url).startsWith(NODE_A)) {
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(abortError()))
          })
        }

        return OK_RESPONSE
      })

      const response = await client.fetch(`${NODE_A}${METHOD_PATH}`)

      expect(response).toBe(OK_RESPONSE)
      expect(fetchSpy).toHaveBeenCalledTimes(2)
      // the abandoned request is aborted, freeing the connection
      expect(fetchSpy.mock.calls[0][1]?.signal?.aborted).toBe(true)
      // the silent node is banned
      expect((await pool.getClient() as unknown as MockClient).url).toBe(NODE_B)
    }, 2000)

    it('should abort a silent node after the default 10s deadline', async () => {
      jest.useFakeTimers()

      try {
        const pool = new GRPCConnectionPool('testnet', { dapiUrl: [NODE_A, NODE_B] })
        const client = await pool.getClient() as unknown as MockClient

        fetchSpy.mockImplementation(async (url, init) => {
          if (String(url).startsWith(NODE_A)) {
            return await new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => reject(abortError()))
            })
          }

          return OK_RESPONSE
        })

        const request = client.fetch(`${NODE_A}${METHOD_PATH}`)

        await jest.advanceTimersByTimeAsync(10_000)
        await jest.advanceTimersByTimeAsync(10)

        await expect(request).resolves.toBe(OK_RESPONSE)
      } finally {
        jest.useRealTimers()
      }
    }, 2000)

    it('should abort the underlying fetch when the caller aborts, without retrying or banning', async () => {
      const pool = new GRPCConnectionPool('testnet', { dapiUrl: [NODE_A, NODE_B], requestTimeout: 5000 })
      const client = await pool.getClient() as unknown as MockClient
      const abortController = new AbortController()

      hangingFetch(fetchSpy)

      const request = client.fetch(`${NODE_A}${METHOD_PATH}`, { signal: abortController.signal })
      abortController.abort()

      await expect(request).rejects.toThrow('The operation was aborted')
      expect(fetchSpy).toHaveBeenCalledTimes(1)
      // the caller's signal is wrapped, but its abort still reaches the fetch
      expect(fetchSpy.mock.calls[0][1]?.signal).not.toBe(abortController.signal)
      expect(fetchSpy.mock.calls[0][1]?.signal?.aborted).toBe(true)
      // NODE_A is not banned
      expect((await pool.getClient() as unknown as MockClient).url).toBe(NODE_B)
      expect((await pool.getClient() as unknown as MockClient).url).toBe(NODE_A)
    }, 2000)

    it('should not apply the deadline to streams', async () => {
      const pool = new GRPCConnectionPool('testnet', { dapiUrl: NODE_A, requestTimeout: 30 })
      const client = await pool.getClient() as unknown as MockClient

      let resolveStream: (response: Response) => void = () => {}
      fetchSpy.mockImplementation(async () => await new Promise<Response>(resolve => {
        resolveStream = resolve
      }))

      const request = client.fetch(`${NODE_A}${STREAM_PATH}`)

      await new Promise(resolve => setTimeout(resolve, 80))

      expect(fetchSpy).toHaveBeenCalledTimes(1)
      expect(fetchSpy.mock.calls[0][1]?.signal?.aborted ?? false).toBe(false)

      resolveStream(OK_RESPONSE)
      await expect(request).resolves.toBe(OK_RESPONSE)
    }, 2000)

    it('should not apply the deadline to waitForStateTransitionResult', async () => {
      const pool = new GRPCConnectionPool('testnet', { dapiUrl: NODE_A, requestTimeout: 30 })
      const client = await pool.getClient() as unknown as MockClient

      let resolveLongPoll: (response: Response) => void = () => {}
      fetchSpy.mockImplementation(async () => await new Promise<Response>(resolve => {
        resolveLongPoll = resolve
      }))

      const request = client.fetch(`${NODE_A}${LONG_POLL_PATH}`)

      await new Promise(resolve => setTimeout(resolve, 80))

      expect(fetchSpy).toHaveBeenCalledTimes(1)
      expect(fetchSpy.mock.calls[0][1]?.signal?.aborted ?? false).toBe(false)

      resolveLongPoll(OK_RESPONSE)
      await expect(request).resolves.toBe(OK_RESPONSE)
    }, 2000)

    it('should not retry a broadcast that hit the deadline', async () => {
      const pool = new GRPCConnectionPool('testnet', { dapiUrl: [NODE_A, NODE_B], requestTimeout: 30 })
      const client = await pool.getClient() as unknown as MockClient

      hangingFetch(fetchSpy)

      await expect(client.fetch(`${NODE_A}${BROADCAST_PATH}`)).rejects.toMatchObject({ name: 'TimeoutError', message: 'Request timed out after 30ms' })
      expect(fetchSpy).toHaveBeenCalledTimes(1)
    }, 2000)

    it('should reject with a timeout error when the deadline exhausts the retries', async () => {
      const pool = new GRPCConnectionPool('testnet', { dapiUrl: [NODE_A, NODE_B], retries: 1, requestTimeout: 30 })
      const client = await pool.getClient() as unknown as MockClient

      hangingFetch(fetchSpy)

      await expect(client.fetch(`${NODE_A}${METHOD_PATH}`)).rejects.toMatchObject({ name: 'TimeoutError', message: 'Request timed out after 30ms' })
    }, 2000)

    it('should reject with a timeout error when no other node is available', async () => {
      const pool = new GRPCConnectionPool('testnet', { dapiUrl: NODE_A, requestTimeout: 30 })
      const client = await pool.getClient() as unknown as MockClient

      hangingFetch(fetchSpy)

      await expect(client.fetch(`${NODE_A}${METHOD_PATH}`)).rejects.toMatchObject({ name: 'TimeoutError', message: 'Request timed out after 30ms' })
    }, 2000)

    it('should reset the ban escalation after a successful request', async () => {
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000)
      const pool = new GRPCConnectionPool('testnet', { dapiUrl: [NODE_A, NODE_B] })

      pool.banNode(await pool.getClient())

      now.mockReturnValue(1_000_000 + 61_000)
      await pool.getClient()
      const recovered = await pool.getClient()

      fetchSpy.mockResolvedValueOnce(OK_RESPONSE)
      await (recovered as unknown as MockClient).fetch(`${NODE_A}${METHOD_PATH}`)

      pool.banNode(recovered)

      // the ban after a successful request lasts 60s again, not 60s * e
      now.mockReturnValue(1_000_000 + 61_000 + 61_000)

      const urls = [
        (await pool.getClient() as unknown as MockClient).url,
        (await pool.getClient() as unknown as MockClient).url
      ]

      expect(urls).toContain(NODE_A)
    })

    it.each([0, -1, 1.5])('should reject requestTimeout = %s', (requestTimeout) => {
      expect(() => new GRPCConnectionPool('testnet', { requestTimeout })).toThrow('GRPC requestTimeout must be a positive integer')
    })

    it('should default requestTimeout to 10 seconds', () => {
      const pool = new GRPCConnectionPool('testnet', { dapiUrl: NODE_A })

      expect(pool.requestTimeout).toBe(10_000)
    })
  })

  describe('DashPlatformSDK options', () => {
    it('should pass requestTimeout to the pool', () => {
      const sdk = new DashPlatformSDK({ network: 'testnet', requestTimeout: 1234, grpc: { dapiUrl: NODE_A } })

      expect((sdk.grpcPool as GRPCConnectionPool).requestTimeout).toBe(1234)
    })

    it('should prefer grpc.requestTimeout over the top-level option', () => {
      const sdk = new DashPlatformSDK({ network: 'testnet', requestTimeout: 1234, grpc: { dapiUrl: NODE_A, requestTimeout: 4321 } })

      expect((sdk.grpcPool as GRPCConnectionPool).requestTimeout).toBe(4321)
    })
  })
})
