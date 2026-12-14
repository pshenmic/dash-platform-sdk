import { GrpcWebFetchTransport } from '@protobuf-ts/grpcweb-transport'
import { PlatformClient } from '../proto/generated/platform.client.js'
import { GetStatusRequest } from '../proto/generated/platform.js'
import getCurrentQuorumsInfo, { CurrentQuorumsInfo } from './node/getCurrentQuorumsInfo.js'
import { Network } from '../types.js'
import { fetchWithDetails } from './utils/fetchWithDetails.js'
import { LATEST_PLATFORM_VERSION, MIN_PROTOCOL_VERSION } from './constants.js'
import sleep from './utils/sleep.js'

const GRPC_DEFAULT_CONNECT_RETRIES = 5
const GRPC_DEFAULT_POOL_LIMIT = 15
const GRPC_DEFAULT_REQUEST_TIMEOUT_MS = 10 * 1000
const RETRY_DELAY_MS = 10

const NODE_BASE_BAN_PERIOD_MS = 60 * 1000
const NODE_DEFAULT_RATE_LIMIT_MS = 60 * 1000
const NODE_MAX_RATE_LIMIT_MS = 5 * 60 * 1000
// random spread of the quota weight, so the choice is not deterministic
const NODE_QUOTA_JITTER = 0.1

const SEED_DISCOVERY_DELAY_MS = 2500
const SEED_DISCOVERY_TIMEOUT_MS = 3000
const VALIDATOR_DISCOVERY_INTERVAL_MS = 10 * 60 * 1000

const VALIDATOR_CHECK_CONCURRENCY = 2
const VALIDATOR_CHECK_MAX_BLOCK_AGE_MS = 10 * 60 * 1000
const VALIDATOR_CHECK_MIN_HEALTHY = 2
const VALIDATOR_CHECK_TIMEOUT_MS = 5000

export interface GRPCOptions {
  poolLimit?: number
  dapiUrl?: string | string[]
  retries?: number
  /**
   * Deadline of a single request attempt in milliseconds, the request is aborted and retried on another node when it expires.
   * Streams and long-polling requests are not limited by it. Default is 10 seconds
   */
  requestTimeout?: number
  /**
   * Minimal protocol version of the nodes, nodes with the protocol version from `minProtocolVersion` up to the latest
   * version supported by the SDK are used. By default, nodes with any protocol version up to the latest one are used.
   * The SDK starts with the higher of it and the lowest version the network runs, see {GRPCPool.protocolVersion}
   */
  minProtocolVersion?: number
  /** Custom connection pool, if set, `poolLimit`, `dapiUrl` and `retries` are ignored **/
  pool?: GRPCPool
}

/**
 * Minimal interface the SDK requires from a GRPC connection pool.
 * Implement it to supply your own node selection, retries, transport options, etc.
 */
export interface GRPCPool {
  network: Network
  getClient: (abortController?: AbortController) => PlatformClient | Promise<PlatformClient>
  /** How many times a request is retried on another node, if not set, the SDK default is used **/
  retries?: number
  /** Temporarily excludes the node that served the request of the client from node selection, e.g. after an invalid proof **/
  banNode?: (client: PlatformClient) => void
  /** Lifts the ban of the node that served the request of the client, e.g. after its response was verified **/
  unbanNode?: (client: PlatformClient) => void
  /** Requests and verifies proofs of the queries, `true` if not set **/
  proofs?: boolean
  /**
   * Protocol version used to verify proofs and to parse responses, the lowest version the network runs if not set.
   * Raised by the SDK to the protocol version of the responses whose proof and quorum signature were verified,
   * it is never lowered and versions unknown to the SDK are ignored
   */
  protocolVersion?: number
}

export interface MasternodeInfo {
  proTxHash: string
  address: string
  payee: string
  status: string
  type: string
  platformNodeID: string
  platformP2PPort: number
  platformHTTPPort: number
  pospenaltyscore: number
  consecutivePayments: number
  lastpaidtime: number
  lastpaidblock: number
  owneraddress: string
  votingaddress: string
  collateraladdress: string
  pubkeyoperator: string
}

const seedNodes = {
  testnet: [
    // seed-1.pshenmic.dev
    'https://153.80.206.232:1443',
    // DCG seed
    'https://seed-1.testnet.networks.dash.org:1443',
    // Testnet validator
    'https://68.67.122.1:1443'
  ],
  mainnet: [
    // seed-1.pshenmic.dev
    'https://153.80.206.97:443',
    // DCG seed
    'https://seed-1.mainnet.networks.dash.org:443',
    // validator
    'https://95.216.146.18:443'
  ]
}

const DAPI_PORTS = {
  testnet: 1443,
  mainnet: 443
}

const isAbortError = (error: unknown): boolean => error instanceof Error && error.name === 'AbortError'

// errors raised before the request is sent to the node, so it is always safe to send it to another node
const CONNECT_ERROR_CODES = ['UND_ERR_CONNECT_TIMEOUT', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN', 'ENETDOWN']

const isConnectError = (error: unknown): boolean => {
  if (!(error instanceof Error)) {
    return false
  }

  const { code } = error as { code?: unknown }

  // ECONNRESET is a connect error only if the connection was reset during the TLS handshake,
  // otherwise it may happen after the request was sent
  return CONNECT_ERROR_CODES.includes(String(code)) ||
    (code === 'ECONNRESET' && error.message.includes('before secure TLS connection was established')) ||
    isConnectError(error.cause)
}

export const createClient = (url: string, abortController?: AbortController, fetch: typeof globalThis.fetch = fetchWithDetails): PlatformClient => {
  return new PlatformClient(new GrpcWebFetchTransport({
    baseUrl: url,
    abort: abortController?.signal,
    fetch
  }))
}

const withTimeout = async <T>(request: (abortController: AbortController) => Promise<T>, timeoutMs = SEED_DISCOVERY_TIMEOUT_MS): Promise<T> => {
  const abortController = new AbortController()
  let timeout: ReturnType<typeof setTimeout> | undefined

  try {
    return await Promise.race([
      request(abortController),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          abortController.abort()
          reject(new Error(`Request timed out after ${timeoutMs}ms`))
        }, timeoutMs)
      })
    ])
  } finally {
    if (timeout != null) {
      clearTimeout(timeout)
    }
  }
}

const isNodeHealthy = async (url: string, minProtocolVersion?: number): Promise<boolean> => {
  try {
    const response = await withTimeout(async abortController => {
      const { response } = await createClient(url, abortController).getStatus(GetStatusRequest.create({}))

      return response
    }, VALIDATOR_CHECK_TIMEOUT_MS)

    if (response.version.oneofKind !== 'v0') {
      return false
    }

    const { version, chain, time } = response.version.v0

    if (chain == null || Boolean(chain.catchingUp)) {
      return false
    }

    const protocol = version?.protocol?.drive

    if (protocol == null) {
      return false
    }

    if (protocol.current < (minProtocolVersion ?? 1) || protocol.current > Number(LATEST_PLATFORM_VERSION)) {
      return false
    }

    // local time is in seconds, block time is in milliseconds
    if (time?.block == null || Number(time.local) * 1000 - Number(time.block) > VALIDATOR_CHECK_MAX_BLOCK_AGE_MS) {
      return false
    }

    return true
  } catch (e) {
    return false
  }
}

const shuffle = <T>(array: T[]): T[] => {
  const result = [...array]

  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[result[i], result[j]] = [result[j], result[i]]
  }

  return result
}

interface Quota {
  limit: number
  remaining: number
  resetAt: number
}

interface NodeState {
  bannedTimes: number
  excludedUntil: number
  weight: number
  quota?: Quota
}

const parseQuota = (headers: Headers): Quota | undefined => {
  const limit = headers.get('ratelimit-limit')
  const remaining = headers.get('ratelimit-remaining')

  if (limit == null || remaining == null) {
    return undefined
  }

  const limitValue = Number(limit)
  const remainingValue = Number(remaining)

  if (!Number.isFinite(limitValue) || limitValue <= 0 || !Number.isFinite(remainingValue) || remainingValue < 0) {
    return undefined
  }

  const reset = Number(headers.get('ratelimit-reset'))

  return {
    limit: limitValue,
    remaining: remainingValue,
    resetAt: Number.isFinite(reset) && reset > 0 ? Date.now() + reset * 1000 : Infinity
  }
}

export default class GRPCConnectionPool implements GRPCPool {
  network: Network
  dapiUrls: string[] = []
  readonly retries: number
  readonly requestTimeout: number
  proofs?: boolean
  protocolVersion: number

  #poolLimit: number
  #dapiUrl?: string | string[]
  #minProtocolVersion?: number
  #lastNode?: string
  #initialization?: Promise<void>
  #lastDiscovery?: number
  #fallbackUrls: string[] = []
  #nodeStates = new Map<string, NodeState>()
  #clientNodes = new WeakMap<PlatformClient, string>()

  constructor (network: Network, grpcOptions?: GRPCOptions) {
    const retries = grpcOptions?.retries ?? GRPC_DEFAULT_CONNECT_RETRIES

    if (!Number.isInteger(retries) || retries < 0) {
      throw new Error(`GRPC retries must be a non-negative integer, got ${String(retries)}`)
    }

    const requestTimeout = grpcOptions?.requestTimeout ?? GRPC_DEFAULT_REQUEST_TIMEOUT_MS

    if (!Number.isInteger(requestTimeout) || requestTimeout <= 0) {
      throw new Error(`GRPC requestTimeout must be a positive integer, got ${String(requestTimeout)}`)
    }

    const minProtocolVersion = grpcOptions?.minProtocolVersion

    if (minProtocolVersion != null && (!Number.isInteger(minProtocolVersion) || minProtocolVersion < 1 || minProtocolVersion > Number(LATEST_PLATFORM_VERSION))) {
      throw new Error(`GRPC minProtocolVersion must be an integer from 1 to ${Number(LATEST_PLATFORM_VERSION)}, got ${String(minProtocolVersion)}`)
    }

    this.#minProtocolVersion = minProtocolVersion
    // nodes run at least `minProtocolVersion`, but the SDK never starts below the lowest version the network runs
    this.protocolVersion = Math.max(minProtocolVersion ?? 0, MIN_PROTOCOL_VERSION[network])
    this.network = network
    this.#poolLimit = grpcOptions?.poolLimit ?? GRPC_DEFAULT_POOL_LIMIT
    this.#dapiUrl = grpcOptions?.dapiUrl
    this.retries = retries
    this.requestTimeout = requestTimeout

    // start initialization in the background, failures are reported on the first request
    this.#initialization = this.#initializePool()
    this.#initialization.catch(() => {})
  }

  async #initializePool (): Promise<void> {
    const { network } = this

    if (this.#dapiUrl != null) {
      if (typeof this.#dapiUrl !== 'string' && !Array.isArray(this.#dapiUrl)) {
        throw new Error('Unrecognized DAPI URL')
      }

      // trailing slash is removed, so the GRPC method path can be appended to the url
      this.dapiUrls = [...new Set([this.#dapiUrl].flat().map(url => url.replace(/\/+$/, '')))]

      if (this.dapiUrls.length === 0) {
        throw new Error('DAPI URL list is empty')
      }

      return
    }

    // The first request is the healthcheck: start from the primary seed, keep the rest as
    // fallbacks for retries, and promote healthy ones in the background.
    const seeds = [seedNodes[network][0], ...shuffle(seedNodes[network].slice(1))]
    this.dapiUrls = [seeds[0]]
    this.#fallbackUrls = seeds.slice(1)
    this.#probeFallbacks()
  }

  #probeFallbacks (): void {
    for (const url of [...this.#fallbackUrls]) {
      void isNodeHealthy(url, this.#minProtocolVersion).then(healthy => {
        if (healthy) {
          this.#promoteFallback(url)
        }
      })
    }
  }

  #promoteFallback (url: string): void {
    if (!this.#fallbackUrls.includes(url)) {
      return
    }

    this.#fallbackUrls = this.#fallbackUrls.filter(fallback => fallback !== url)
    this.dapiUrls.push(url)
  }

  #scheduleDiscovery (): void {
    const lastDiscovery = this.#lastDiscovery

    if (this.#dapiUrl != null || (lastDiscovery != null && Date.now() - lastDiscovery < VALIDATOR_DISCOVERY_INTERVAL_MS)) {
      return
    }

    this.#lastDiscovery = Date.now()

    setTimeout(() => {
      void this.#discoverValidators().catch(() => {})
    }, lastDiscovery == null ? SEED_DISCOVERY_DELAY_MS : 0)
  }

  async #discoverValidators (): Promise<void> {
    const { network } = this
    const quorumsInfo = await this.#fetchQuorumsInfo()
    const validators = shuffle([...new Set(quorumsInfo.validatorSets
      .flatMap(validatorSet => validatorSet.members)
      .filter(member => !member.isBanned)
      .map(member => `https://${member.nodeIp}:${DAPI_PORTS[network]}`))])

    if (validators.length === 0) {
      return
    }

    const healthyValidators: string[] = []
    let validatorIndex = 0

    const checkValidator = async (): Promise<void> => {
      while (validatorIndex < validators.length && healthyValidators.length < this.#poolLimit) {
        const url = validators[validatorIndex++]

        if (await isNodeHealthy(url, this.#minProtocolVersion)) {
          healthyValidators.push(url)

          if (healthyValidators.length >= VALIDATOR_CHECK_MIN_HEALTHY) {
            this.dapiUrls = healthyValidators.slice(0, this.#poolLimit)
          }
        }
      }
    }

    await Promise.all(Array.from({ length: VALIDATOR_CHECK_CONCURRENCY }, async () => await checkValidator()))
  }

  async #fetchQuorumsInfo (): Promise<CurrentQuorumsInfo> {
    const winner = new AbortController()

    try {
      return await Promise.any(shuffle([...seedNodes[this.network]]).map(async seed =>
        await withTimeout(async abortController => {
          winner.signal.addEventListener('abort', () => abortController.abort())

          return await getCurrentQuorumsInfo({ network: this.network, getClient: () => createClient(seed, abortController) })
        })))
    } finally {
      winner.abort()
    }
  }

  async getClient (abortController?: AbortController): Promise<PlatformClient> {
    // retry initialization if the previous attempt failed
    this.#initialization ??= this.#initializePool()

    const initialization = this.#initialization

    try {
      await initialization
    } catch (e) {
      // other callers may have already started a new attempt
      if (this.#initialization === initialization) {
        this.#initialization = undefined
      }

      throw e
    }

    if (this.dapiUrls.length === 0) {
      throw new Error('DAPI URL list is empty')
    }

    const dapiUrl = this.#nextNode()

    if (dapiUrl == null) {
      throw new Error(`All ${this.dapiUrls.length} DAPI nodes are temporarily banned or rate limited, no available nodes to send the request to`)
    }

    const client: PlatformClient = createClient(dapiUrl, abortController, this.#createFetchWithRetry(dapiUrl, url => this.#clientNodes.set(client, url)))

    this.#clientNodes.set(client, dapiUrl)

    return client
  }

  banNode (client: PlatformClient): void {
    const url = this.#clientNodes.get(client)

    if (url != null) {
      this.#ban(url)
    }
  }

  unbanNode (client: PlatformClient): void {
    const url = this.#clientNodes.get(client)

    if (url != null) {
      this.#resetNode(url)
    }
  }

  #state (url: string): NodeState {
    const state = this.#nodeStates.get(url)

    if (state != null) {
      return state
    }

    const created: NodeState = { bannedTimes: 0, excludedUntil: 0, weight: 0 }

    this.#nodeStates.set(url, created)

    return created
  }

  #resetNode (url: string): void {
    const state = this.#nodeStates.get(url)

    if (state != null) {
      state.bannedTimes = 0
      state.excludedUntil = 0
    }
  }

  #ban (url: string): void {
    if (this.dapiUrls.length + this.#fallbackUrls.length <= 1) {
      return
    }

    const state = this.#state(url)

    state.excludedUntil = Date.now() + NODE_BASE_BAN_PERIOD_MS * Math.exp(state.bannedTimes)
    state.bannedTimes++
    state.weight = 0
  }

  #rateLimit (url: string, retryAfterMs?: number): void {
    if (this.dapiUrls.length + this.#fallbackUrls.length <= 1) {
      return
    }

    const state = this.#state(url)

    state.excludedUntil = Date.now() + Math.min(retryAfterMs ?? NODE_DEFAULT_RATE_LIMIT_MS, NODE_MAX_RATE_LIMIT_MS)
    state.weight = 0
  }

  #isAvailable (url: string, exclude: string[]): boolean {
    return !exclude.includes(url) && (this.#nodeStates.get(url)?.excludedUntil ?? 0) <= Date.now()
  }

  #recordQuota (url: string, headers: Headers): void {
    const quota = parseQuota(headers)

    if (quota != null) {
      this.#state(url).quota = quota
    }
  }

  #quotaRatio (url: string): number | undefined {
    const quota = this.#nodeStates.get(url)?.quota

    if (quota == null) {
      return undefined
    }

    return (Date.now() >= quota.resetAt ? quota.limit : quota.remaining) / quota.limit
  }

  #nextNode (exclude: string[] = []): string | undefined {
    const available = this.dapiUrls.filter(url => this.#isAvailable(url, exclude))

    if (available.length === 0) {
      const fallback = this.#fallbackUrls.find(url => this.#isAvailable(url, exclude))

      if (fallback != null) {
        this.#promoteFallback(fallback)
      }

      return fallback
    }

    const url = this.#selectNode(available)

    this.#lastNode = url

    return url
  }

  #selectNode (available: string[]): string {
    const ratios = available.map(url => this.#quotaRatio(url))

    if (ratios.every(ratio => ratio == null)) {
      return this.#roundRobin(available)
    }

    const weights = ratios.map(ratio => ratio == null
      ? 1
      : ratio * (1 + (Math.random() * 2 - 1) * NODE_QUOTA_JITTER))
    const total = weights.reduce((sum, weight) => sum + weight, 0)

    if (total === 0) {
      return this.#roundRobin(available)
    }

    let selected = 0
    let selectedWeight = -Infinity

    for (let i = 0; i < available.length; i++) {
      const state = this.#state(available[i])

      state.weight += weights[i]

      if (state.weight > selectedWeight) {
        selected = i
        selectedWeight = state.weight
      }
    }

    this.#state(available[selected]).weight -= total

    return available[selected]
  }

  #roundRobin (available: string[]): string {
    const previous = this.#lastNode == null ? -1 : available.indexOf(this.#lastNode)

    return available[(previous + 1) % available.length]
  }

  #createFetchWithRetry (dapiUrl: string, onNodeChange: (url: string) => void): typeof globalThis.fetch {
    return async (input, init) => {
      // transport always requests `${dapiUrl}/${service}/${method}`
      const methodPath = String(input).slice(dapiUrl.length)
      // streams and long-polls are aborted only by the caller's signal
      const hasDeadline = !methodPath.includes('subscribe') && !methodPath.includes('waitForStateTransitionResult')
      const outerSignal = init?.signal
      const triedUrls = [dapiUrl]
      let nodeUrl = dapiUrl

      for (let retry = 0; ; retry++) {
        const abortController = hasDeadline ? new AbortController() : undefined
        const onOuterAbort = (): void => abortController?.abort()
        const timeout = hasDeadline ? setTimeout(() => abortController?.abort(), this.requestTimeout) : undefined

        if (abortController != null) {
          outerSignal?.addEventListener('abort', onOuterAbort)

          if (outerSignal?.aborted === true) {
            abortController.abort()
          }
        }

        try {
          const response = await fetchWithDetails(`${nodeUrl}${methodPath}`, abortController != null ? { ...init, signal: abortController.signal } : init)

          this.#recordQuota(nodeUrl, response.headers)

          // shortcut: only headers are checked, RESOURCE_EXHAUSTED from body trailers is not retried
          if (response.status === 429 || response.headers.get('grpc-status') === '8') {
            const reset = Number(response.headers.get('ratelimit-reset'))

            this.#rateLimit(nodeUrl, reset > 0 ? reset * 1000 : undefined)

            const canRetry = outerSignal?.aborted !== true && retry < this.retries
            const nextUrl = canRetry ? this.#nextNode(triedUrls) : undefined

            if (nextUrl == null) {
              return response
            }

            // release the connection instead of waiting for GC
            await response.body?.cancel().catch(() => {})

            triedUrls.push(nextUrl)
            nodeUrl = nextUrl
            onNodeChange(nextUrl)

            continue
          }

          this.#resetNode(nodeUrl)
          this.#scheduleDiscovery()

          return response
        } catch (e) {
          // the deadline abort is retryable, the caller's abort is not
          const timedOut = abortController?.signal.aborted === true && outerSignal?.aborted !== true
          const error = timedOut
            ? Object.assign(new Error(`Request timed out after ${this.requestTimeout}ms`, { cause: e }), { name: 'TimeoutError' })
            : e
          // broadcast may already be received, so it is retried only if the connection was not established
          const isRetryable = methodPath.includes('broadcast') ? isConnectError(e) : (!isAbortError(e) || timedOut)

          if (!isRetryable || outerSignal?.aborted === true) {
            throw error
          }

          this.#ban(nodeUrl)

          if (retry >= this.retries) {
            throw error
          }

          await sleep(RETRY_DELAY_MS)

          const nextUrl = outerSignal?.aborted !== true ? this.#nextNode(triedUrls) : undefined

          if (nextUrl == null) {
            throw error
          }

          triedUrls.push(nextUrl)
          nodeUrl = nextUrl
          onNodeChange(nextUrl)
        } finally {
          clearTimeout(timeout)

          if (abortController != null) {
            outerSignal?.removeEventListener('abort', onOuterAbort)
          }
        }
      }
    }
  }
}
