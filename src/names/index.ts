import { GRPCPool } from '../grpcConnectionPool.js'
import { QuorumKeyProvider } from '../quorumKeyProvider.js'
import {
  DataContractWASM,
  DocumentWASM,
  IdentifierLike,
  IdentifierWASM,
  PlatformVersionLike,
  PrivateKeyWASM
} from 'pshenmic-dpp'
import searchByName from './searchByName.js'
import searchByIdentity from './searchByIdentity.js'
import registerName from './registerName.js'
import deleteName from './deleteName.js'
import tombstoneName from './tombstoneName.js'
import validateName from './validateName.js'
import getIdentityByIdentifier from '../identities/getIdentityByIdentifier.js'
import convertToHomographSafeChars from '../utils/convertToHomographSafeChars.js'
import testNameContested from './testNameContested.js'
import getDataContractByIdentifier from '../dataContracts/getDataContractByIdentifier.js'
import { DPNS_DATA_CONTRACT_ID } from '../constants.js'

/**
 * Functions related to DPNS names (usernames)
 *
 * @hideconstructor
 */
export class NamesController {
  /** @ignore **/
  grpcPool: GRPCPool
  /** @ignore **/
  quorumKeyProvider: QuorumKeyProvider

  private dataContract: DataContractWASM

  constructor (grpcPool: GRPCPool, quorumKeyProvider: QuorumKeyProvider) {
    this.grpcPool = grpcPool
    this.quorumKeyProvider = quorumKeyProvider
  }

  /**
   * Searches for a registered DPNS name in the network
   *
   * Should be in a human-readable format, for example pshenmic.dash
   *
   * Returns a {DocumentWASM} document of type 'domain' from DPNS system data contract if found,
   * returns null if not found.
   *
   * https://testnet.platform-explorer.com/dataContract/GWRSAVFMjXx8HpQFaNJMqBV7MBgMK4br5UESsB4S31Ec?tab=schema
   *
   * @param name {string}
   *
   * @return Promise<DocumentWASM | null>
   */
  async searchByName (name: string): Promise<DocumentWASM[]> {
    const validation = validateName(name)

    if (validation != null) {
      throw new Error(validation)
    }

    const contract = await this.getDataContract()

    return await searchByName(this.grpcPool, this.quorumKeyProvider, name, contract)
  }

  /**
   * Tests a given username against contested names rules.
   * Contested names includes an additional fee of 0.2 Dash
   * as a voting resolution fee
   *
   * This function return boolean whether given username (f.e pshenmic.dash)
   * falls under contested names rules.
   * @param name
   */
  testNameContested (name: string): boolean {
    const validation = validateName(name)

    if (validation != null) {
      throw new Error(validation)
    }

    const [label] = name.split('.')

    const normalizedLabel = convertToHomographSafeChars(label)

    return testNameContested(normalizedLabel)
  }

  async searchByIdentity (identifier: IdentifierLike): Promise<DocumentWASM[]> {
    const contract = await this.getDataContract()

    return await searchByIdentity(this.grpcPool, this.quorumKeyProvider, new IdentifierWASM(identifier), contract)
  }

  /**
   * Performs a DPNS name registration sequence
   * Contested names include an additional fee of 0.1 Dash on protocol v14+,
   * or 0.2 Dash on earlier protocol versions.
   * Check your name is contested with .testNameContested(name) method to check if additional fee will be charged
   *
   * On protocol v15+ (DPNS v3) the registration uses preorder hashes instead of a salt.
   *
   * @param name {string} username (ex. pshenmic.dash)
   * @param identityId {IdentifierLike} identity identifier
   * @param privateKey {PrivateKeyWASM} Authentication / High private key from your identity
   * @param preorderSalt {Uint8Array=} Optional 32 bytes salt of an already existing preorder document (DPNS v2 only).
   * If provided, preorder step is skipped
   * @param platformVersion {PlatformVersionLike=} Optional platform version used to create preorder and domain documents (protocol version of the network by default)
   *
   * @return {Promise<Uint8Array | undefined>} preorder salt on DPNS v2 (also attached as `preorderSalt` to the error if domain broadcast fails),
   * undefined on DPNS v3, which has no salt
   */
  async registerName (name: string, identityId: IdentifierLike, privateKey: PrivateKeyWASM, preorderSalt?: Uint8Array, platformVersion?: PlatformVersionLike): Promise<Uint8Array | undefined> {
    const validation = validateName(name)

    if (validation != null) {
      throw new Error(validation)
    }

    const identity = await getIdentityByIdentifier(this.grpcPool, this.quorumKeyProvider, identityId)

    return await registerName(this.grpcPool, this.quorumKeyProvider, name, identity, privateKey, preorderSalt, platformVersion)
  }

  /**
   * Deletes a DPNS name (protocol v15+). The name is free again: anybody may register it.
   * A contested name can not be deleted, only tombstoned with {tombstoneName}.
   *
   * @param name {string} username (ex. pshenmic.dash)
   * @param identityId {IdentifierLike} identity identifier
   * @param privateKey {PrivateKeyWASM} Authentication / High private key from your identity
   * @param platformVersion {PlatformVersionLike=} Optional platform version (protocol version of the network by default)
   *
   * @return {Promise<IdentifierWASM>} id of the deleted domain document
   */
  async deleteName (name: string, identityId: IdentifierLike, privateKey: PrivateKeyWASM, platformVersion?: PlatformVersionLike): Promise<IdentifierWASM> {
    const validation = validateName(name)

    if (validation != null) {
      throw new Error(validation)
    }

    const identity = await getIdentityByIdentifier(this.grpcPool, this.quorumKeyProvider, identityId)
    const contract = await this.getDataContract()

    return await deleteName(this.grpcPool, this.quorumKeyProvider, name, identity, privateKey, contract, platformVersion)
  }

  /**
   * Tombstones a DPNS name (protocol v15+): the name is deleted and nobody can register it
   * while the tombstone exists. A tombstone can not be undone. Any registered name can be
   * tombstoned, including a contested one.
   *
   * @param name {string} username (ex. pshenmic.dash)
   * @param identityId {IdentifierLike} identity identifier
   * @param privateKey {PrivateKeyWASM} Authentication / High private key from your identity
   * @param platformVersion {PlatformVersionLike=} Optional platform version used to create the tombstone document (protocol version of the network by default)
   *
   * @return {Promise<DocumentWASM>} the tombstone document
   */
  async tombstoneName (name: string, identityId: IdentifierLike, privateKey: PrivateKeyWASM, platformVersion?: PlatformVersionLike): Promise<DocumentWASM> {
    const validation = validateName(name)

    if (validation != null) {
      throw new Error(validation)
    }

    const identity = await getIdentityByIdentifier(this.grpcPool, this.quorumKeyProvider, identityId)

    return await tombstoneName(this.grpcPool, this.quorumKeyProvider, name, identity, privateKey, platformVersion)
  }

  /**
   * Converts DPNS name to normalized format (ex. alice.dash -> al1ce.dash)
   *
   * source: https://github.com/dashpay/platform/blob/master/packages/js-dash-sdk/src/utils/convertToHomographSafeChars.ts
   *
   *
   * @param label {string}
   *
   * @return {string}
   */
  normalizeLabel (label: string): string {
    return convertToHomographSafeChars(label)
  }

  /**
   * Validates a DPNS name that you would like to register
   *
   * @param fullName {string} full DPNS name (ex. pshenmic.dash)
   *
   * @return {string} null if valid or string with a reason
   */
  validateName (fullName: string): null | string {
    return validateName(fullName)
  }

  private async getDataContract (): Promise<DataContractWASM> {
    if (this.dataContract == null) {
      this.dataContract = await getDataContractByIdentifier(this.grpcPool, this.quorumKeyProvider, DPNS_DATA_CONTRACT_ID)
    }

    return this.dataContract
  }
}
