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

// first ban lasts 60 seconds, every next ban without a successful request in between lasts e times longer
const NODE_BASE_BAN_PERIOD_MS = 60 * 1000
const NODE_DEFAULT_RATE_LIMIT_MS = 60 * 1000
// a wrong node clock or header value must not park a node for hours
const NODE_MAX_RATE_LIMIT_MS = 5 * 60 * 1000

// Seeds bootstrap the pool without blocking init. Validator discovery runs after the first
// successful request, so it never competes with the first queries.
const SEED_DISCOVERY_DELAY_MS = 2500
const SEED_DISCOVERY_TIMEOUT_MS = 3000
// the pool re-reads validators on use once this interval has passed, so idle pools do no work
const VALIDATOR_DISCOVERY_INTERVAL_MS = 10 * 60 * 1000

const VALIDATOR_CHECK_CONCURRENCY = 2
// platform produces empty blocks every 3 minutes, so a healthy chain is never older than that
const VALIDATOR_CHECK_MAX_BLOCK_AGE_MS = 10 * 60 * 1000
// The pool keeps serving requests with the seeds until this many validators are healthy.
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

// Retry-After is either a number of seconds or an HTTP date
const parseRetryAfter = (value: string | null): number | undefined => {
  if (value == null) {
    return undefined
  }

  const seconds = Number(value)

  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1000
  }

  const date = Date.parse(value)

  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now())
}

// HTTP 429, or grpc RESOURCE_EXHAUSTED (8) returned in headers of a trailers-only response
const isRateLimitResponse = (response: Response): boolean =>
  response.status === 429 || response.headers.get('grpc-status') === '8'

// errors raised before the request is sent to the node, so it is always safe to send it to another node
const CONNECT_ERROR_CODES = ['UND_ERR_CONNECT_TIMEOUT', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN', 'ENETDOWN']

/**
 * Checks if the error (or one of its causes) means that the connection to the node could not be established
 */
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

/**
 * Runs a request with an AbortController that is aborted after the given timeout
 */
const withTimeout = async <T>(request: (abortController: AbortController) => Promise<T>, timeoutMs = SEED_DISCOVERY_TIMEOUT_MS): Promise<T> => {
  const abortController = new AbortController()
  let timeout: ReturnType<typeof setTimeout> | undefined

  try {
    // Race with a rejection as well: aborting a fetch is not guaranteed to settle the
    // promise, e.g. while the TLS handshake is stuck, so the timeout must reject explicitly.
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

    // node is still syncing
    if (chain == null || Boolean(chain.catchingUp)) {
      return false
    }

    // node runs a protocol version that is not supported by the SDK
    // (e.g. newer software with incompatible proofs / responses)
    const protocol = version?.protocol?.drive

    if (protocol == null) {
      return false
    }

    // the protocol version of the network is learned from the verified responses, so nodes of any supported version are used
    if (protocol.current < (minProtocolVersion ?? 1) || protocol.current > Number(LATEST_PLATFORM_VERSION)) {
      return false
    }

    // chain is stalled, last block is too old relative to the node's own clock
    // (local time is in seconds, block time is in milliseconds)
    if (time?.block == null || Number(time.local) * 1000 - Number(time.block) > VALIDATOR_CHECK_MAX_BLOCK_AGE_MS) {
      return false
    }

    return true
  } catch (e) {
    return false
  }
}

// Fisher–Yates shuffle
// Randomly shuffles the elements inside of array, having previously cloned it.
const shuffle = <T>(array: T[]): T[] => {
  const result = [...array]

  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[result[i], result[j]] = [result[j], result[i]]
  }

  return result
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
  #nodeIndex = 0
  #initialization?: Promise<void>
  // validator discovery is re-run on use after VALIDATOR_DISCOVERY_INTERVAL_MS
  #lastDiscovery?: number
  // Known seeds that are not in the active pool yet, used only when the active nodes fail
  #fallbackUrls: string[] = []
  // per-node ban escalation and the time the node is skipped until
  #nodeStates = new Map<string, { bannedTimes: number, excludedUntil: number }>()
  // node that served (or is serving) the request of the client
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

  /**
   * Healthchecks the fallback seeds in the background and promotes the healthy ones.
   * An unhealthy seed stays in the fallback list, so a request retry can still try it.
   */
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

  /**
   * Discovers validators after the first request and re-runs it on use once the interval has passed.
   * Nothing is scheduled while the pool is idle, so a replaced pool does not keep polling.
   */
  #scheduleDiscovery (): void {
    if (this.#dapiUrl != null) {
      return
    }

    const lastDiscovery = this.#lastDiscovery

    if (lastDiscovery != null && Date.now() - lastDiscovery < VALIDATOR_DISCOVERY_INTERVAL_MS) {
      return
    }

    this.#lastDiscovery = Date.now()

    // the first discovery is delayed, so it never competes with the first requests
    setTimeout(() => {
      void this.#discoverValidators().catch(() => {
        // keep using the current nodes if discovery fails
      })
    }, lastDiscovery == null ? SEED_DISCOVERY_DELAY_MS : 0)
  }

  /**
   * Fetches the current validator set, healthchecks its nodes and replaces the seeds with
   * the healthy validators. The checks run here, off the critical path, so the first requests
   * are never delayed by them and the long-lived pool does not fill up with lagging nodes.
   */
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

          // Replace the seeds once enough validators are healthy, so a single slow node
          // cannot hold the whole pool. Otherwise the seeds stay as a fallback.
          if (healthyValidators.length >= VALIDATOR_CHECK_MIN_HEALTHY) {
            this.dapiUrls = healthyValidators.slice(0, this.#poolLimit)
          }
        }
      }
    }

    await Promise.all(Array.from({ length: VALIDATOR_CHECK_CONCURRENCY }, async () => await checkValidator()))
  }

  /**
   * Reads the current quorums info from the first responding seed.
   */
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

  /**
   * Waits for the pool initialization and returns a client connected to the next healthy node (round-robin)
   */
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

  /**
   * Bans the node that served the request of the client, e.g. when it returned an invalid proof
   */
  banNode (client: PlatformClient): void {
    const url = this.#clientNodes.get(client)

    if (url != null) {
      this.#ban(url)
    }
  }

  /**
   * Unbans the node that served the request of the client and resets its ban period,
   * should be called once the response of the node was successfully verified
   */
  unbanNode (client: PlatformClient): void {
    const url = this.#clientNodes.get(client)

    if (url != null) {
      this.#nodeStates.delete(url)
    }
  }

  #canExclude (): boolean {
    // a single node is never excluded, otherwise the pool would have no nodes to send requests to
    return this.dapiUrls.length + this.#fallbackUrls.length > 1
  }

  #ban (url: string): void {
    if (!this.#canExclude()) {
      return
    }

    const bannedTimes = this.#nodeStates.get(url)?.bannedTimes ?? 0

    this.#nodeStates.set(url, {
      bannedTimes: bannedTimes + 1,
      excludedUntil: Date.now() + NODE_BASE_BAN_PERIOD_MS * Math.exp(bannedTimes)
    })
  }

  #rateLimit (url: string, retryAfterMs?: number): void {
    if (!this.#canExclude()) {
      return
    }

    this.#nodeStates.set(url, {
      bannedTimes: this.#nodeStates.get(url)?.bannedTimes ?? 0,
      excludedUntil: Date.now() + Math.min(retryAfterMs ?? NODE_DEFAULT_RATE_LIMIT_MS, NODE_MAX_RATE_LIMIT_MS)
    })
  }

  #isExcluded (url: string): boolean {
    const excludedUntil = this.#nodeStates.get(url)?.excludedUntil

    return excludedUntil != null && excludedUntil > Date.now()
  }

  #isAvailable (url: string, exclude: string[]): boolean {
    return !exclude.includes(url) && !this.#isExcluded(url)
  }

  /**
   * Returns the next node in round-robin order, skipping the excluded and temporarily unavailable ones
   */
  #nextNode (exclude: string[] = []): string | undefined {
    for (let i = 0; i < this.dapiUrls.length; i++) {
      // index+1 and drop to 0 when #nodeIndex == this.dapiUrls.length
      const url = this.dapiUrls[this.#nodeIndex++ % this.dapiUrls.length]

      if (this.#isAvailable(url, exclude)) {
        return url
      }
    }

    // Every active node is excluded or already tried: promote a fallback seed into the pool.
    // This keeps the first batch on the primary node while preserving failover.
    const fallback = this.#fallbackUrls.find(url => this.#isAvailable(url, exclude))

    if (fallback != null) {
      this.#promoteFallback(fallback)
      return fallback
    }

    return undefined
  }

  /**
   * Creates a fetch for the client of the given node, that retries the request on other nodes
   * if it failed with a network error or hit the node rate limit
   */
  #createFetchWithRetry (dapiUrl: string, onNodeChange: (url: string) => void): typeof globalThis.fetch {
    return async (input, init) => {
      // transport always requests `${dapiUrl}/${service}/${method}`
      const methodPath = String(input).slice(dapiUrl.length)
      // streams and long-polls wait for the node as long as it takes and are aborted only by the caller's signal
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

          // rate limited: exclude the node until the limit expires and retry on another one
          // shortcut: only the status and headers are checked, RESOURCE_EXHAUSTED from body trailers is not retried
          if (isRateLimitResponse(response)) {
            this.#rateLimit(nodeUrl, parseRetryAfter(response.headers.get('Retry-After')))

            const canRetry = outerSignal?.aborted !== true && retry < this.retries
            const nextUrl = canRetry ? this.#nextNode(triedUrls) : undefined

            if (nextUrl == null) {
              // let the transport surface the original error
              return response
            }

            // release the connection instead of waiting for GC
            await response.body?.cancel().catch(() => {})

            triedUrls.push(nextUrl)
            nodeUrl = nextUrl
            onNodeChange(nextUrl)

            continue
          }

          // a served response clears the node state and its ban escalation
          this.#nodeStates.delete(nodeUrl)

          // The first served request doubles as the seed healthcheck; start the
          // background validator discovery only after it succeeded.
          this.#scheduleDiscovery()

          return response
        } catch (e) {
          // the deadline abort is retryable, the caller's abort is not
          const timedOut = abortController?.signal.aborted === true && outerSignal?.aborted !== true
          // surface the expired deadline as a timeout error instead of a bare abort
          const error = timedOut
            ? Object.assign(new Error(`Request timed out after ${this.requestTimeout}ms`, { cause: e }), { name: 'TimeoutError' })
            : e
          // state transition could already be received by the node,
          // so broadcast is retried only if the connection was not established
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
