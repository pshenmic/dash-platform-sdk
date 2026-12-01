import { PlatformVersionWASM } from 'pshenmic-dpp'
import { Network } from '../types.js'

/**
 * Default amount of documents to retrieve from DAPI
 */
export const DAPI_DEFAULT_LIMIT = 100
export const SHIELDED_MAX_NOTES_PER_QUERY = 8192
export const HALVING_INTERVAL = 210240
export const TESTNET_ACTIVATION_HEIGHT = 1066900
export const MAINNET_ACTIVATION_HEIGHT = 2128896
export const GRPC_DEFAULT_POOL_LIMIT = 5
/**
 * Limits of entries returned by Drive in address balance changes queries, hardcoded in the query handlers
 * (rs-drive-abci/src/query/address_funds), proofs must be verified with the same limit
 */
export const RECENT_ADDRESS_BALANCE_CHANGES_LIMIT = 100
export const RECENT_COMPACTED_ADDRESS_BALANCE_CHANGES_LIMIT = 25

export const DPNS_DATA_CONTRACT_ID = 'GWRSAVFMjXx8HpQFaNJMqBV7MBgMK4br5UESsB4S31Ec'
export const WITHDRAWALS_DATA_CONTRACT_ID = '4fJLR2GYTPFdomuTVvNy3VRrvWgvkKPzqehEBpNf2nk6'
export const LATEST_PLATFORM_VERSION = PlatformVersionWASM.PLATFORM_V15
/**
 * Protocol version the SDK starts with before it learns the protocol version of the network,
 * the lowest version the network still runs. It is raised by the verified responses, see {GRPCPool.protocolVersion}
 */
export const MIN_PROTOCOL_VERSION: Record<Network, PlatformVersionWASM> = {
  mainnet: PlatformVersionWASM.PLATFORM_V13,
  testnet: PlatformVersionWASM.PLATFORM_V13
}
