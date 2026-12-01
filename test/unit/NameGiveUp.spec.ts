import {
  BatchTransitionWASM,
  DataContractWASM,
  DocumentTransitionWASM,
  IdentifierWASM,
  PlatformVersionWASM,
  PrivateKeyWASM,
  StateTransitionWASM
} from 'pshenmic-dpp'
import broadcast from '../../src/stateTransitions/broadcast.js'
import waitForStateTransitionResult from '../../src/stateTransitions/waitForStateTransitionResult.js'
import query from '../../src/documents/query.js'
import deleteName from '../../src/names/deleteName.js'
import tombstoneName from '../../src/names/tombstoneName.js'
import { DashPlatformSDK } from '../../src/DashPlatformSDK.js'
import { DPNS_DATA_CONTRACT_ID } from '../../src/constants.js'

jest.mock('../../src/documents/query')
jest.mock('../../src/stateTransitions/broadcast')
jest.mock('../../src/stateTransitions/waitForStateTransitionResult')

let sdk: DashPlatformSDK

const identityId = 'CKKYnVeKoxCbvuEhiT6MDoQaRyXgDECwtxoKL5cqucZE'
const privateKey = PrivateKeyWASM.fromWIF('XERm528aQWJ3hzEcb79KMQKewbSSJQtni3fWHbu75wDxg6xg6AA3')
const fullName = 'test-identity-050.dash'
const normalizedLabel = 'test-1dent1ty-050'

const transitionOf = (stateTransition: StateTransitionWASM): DocumentTransitionWASM =>
  BatchTransitionWASM.fromStateTransition(stateTransition).transitions[0].toTransition() as DocumentTransitionWASM

const contract: DataContractWASM = Object.create(DataContractWASM.prototype)
Object.defineProperty(contract, 'getSchemas', { value: () => ({ domain: {}, preorder: {}, tombstone: {} }) })

const domainDocument = (ownerId: string): ReturnType<DashPlatformSDK['documents']['create']> =>
  sdk.documents.create(DPNS_DATA_CONTRACT_ID, 'domain', {
    label: 'test-identity-050',
    normalizedLabel,
    parentDomainName: 'dash',
    normalizedParentDomainName: 'dash',
    records: { identity: new IdentifierWASM(ownerId).bytes() },
    subdomainRules: { allowSubdomains: false }
  }, ownerId, 5n, undefined, PlatformVersionWASM.PLATFORM_V15)

describe('DPNS name give up', () => {
  beforeAll(async () => {
    sdk = new DashPlatformSDK({ network: 'testnet' })
  })

  beforeEach(() => {
    jest.mocked(query).mockReset()
    jest.mocked(broadcast).mockReset()
    jest.mocked(waitForStateTransitionResult).mockReset()
  })

  test('should delete a registered name', async () => {
    const identity = await sdk.identities.getIdentityByIdentifier(identityId)
    const domain = domainDocument(identityId)

    jest.mocked(query).mockResolvedValueOnce([domain])

    const deletedId = await deleteName(
      sdk.grpcPool,
      sdk.quorumKeyProvider,
      fullName,
      identity,
      privateKey,
      PlatformVersionWASM.PLATFORM_V15,
      contract
    )

    expect(deletedId.base58()).toEqual(domain.id.base58())
    expect(query).toHaveBeenCalledWith(
      sdk.grpcPool,
      sdk.quorumKeyProvider,
      contract,
      'domain',
      [
        ['normalizedParentDomainName', '==', 'dash'],
        ['normalizedLabel', '==', normalizedLabel]
      ],
      [],
      1
    )
    expect(broadcast).toHaveBeenCalledTimes(1)

    const [transition] = jest.mocked(broadcast).mock.calls.map(([, stateTransition]) => transitionOf(stateTransition))

    expect(transition.documentTypeName).toEqual('domain')
    expect(transition.id.base58()).toEqual(domain.id.base58())
  })

  test('should refuse to delete a contested name', async () => {
    const identity = await sdk.identities.getIdentityByIdentifier(identityId)

    await expect(deleteName(
      sdk.grpcPool,
      sdk.quorumKeyProvider,
      'alice.dash',
      identity,
      privateKey,
      PlatformVersionWASM.PLATFORM_V15,
      contract
    )).rejects.toThrow('Contested DPNS name can not be deleted, tombstone it instead')

    expect(broadcast).not.toHaveBeenCalled()
  })

  test('should refuse to delete a name that is not registered', async () => {
    const identity = await sdk.identities.getIdentityByIdentifier(identityId)

    jest.mocked(query).mockResolvedValueOnce([])

    await expect(deleteName(
      sdk.grpcPool,
      sdk.quorumKeyProvider,
      fullName,
      identity,
      privateKey,
      PlatformVersionWASM.PLATFORM_V15,
      contract
    )).rejects.toThrow('DPNS name test-identity-050.dash is not registered')

    expect(broadcast).not.toHaveBeenCalled()
  })

  test('should refuse to delete a name of another identity', async () => {
    const identity = await sdk.identities.getIdentityByIdentifier(identityId)
    const otherIdentityId = '36LGwPSXef8q8wpdnx4EdDeVNuqCYNAE9boDu5bxytsm'

    jest.mocked(query).mockResolvedValueOnce([domainDocument(otherIdentityId)])

    await expect(deleteName(
      sdk.grpcPool,
      sdk.quorumKeyProvider,
      fullName,
      identity,
      privateKey,
      PlatformVersionWASM.PLATFORM_V15,
      contract
    )).rejects.toThrow('Identity does not own this DPNS name')

    expect(broadcast).not.toHaveBeenCalled()
  })

  test('should tombstone a name', async () => {
    const identity = await sdk.identities.getIdentityByIdentifier(identityId)

    const tombstone = await tombstoneName(
      sdk.grpcPool,
      sdk.quorumKeyProvider,
      fullName,
      identity,
      privateKey,
      PlatformVersionWASM.PLATFORM_V15
    )

    expect(broadcast).toHaveBeenCalledTimes(1)

    const [transition] = jest.mocked(broadcast).mock.calls.map(([, stateTransition]) => transitionOf(stateTransition))

    expect(transition.documentTypeName).toEqual('tombstone')
    expect(transition.createTransition.data).toMatchObject({
      normalizedLabel,
      normalizedParentDomainName: 'dash'
    })
    expect(tombstone.documentTypeName).toEqual('tombstone')
  })

  test('should refuse a give-up before protocol version 15', async () => {
    const identity = await sdk.identities.getIdentityByIdentifier(identityId)

    await expect(deleteName(
      sdk.grpcPool,
      sdk.quorumKeyProvider,
      fullName,
      identity,
      privateKey,
      PlatformVersionWASM.PLATFORM_V14,
      contract
    )).rejects.toThrow('Giving up a DPNS name requires protocol version 15')

    await expect(tombstoneName(
      sdk.grpcPool,
      sdk.quorumKeyProvider,
      fullName,
      identity,
      privateKey,
      PlatformVersionWASM.PLATFORM_V14
    )).rejects.toThrow('Giving up a DPNS name requires protocol version 15')

    expect(broadcast).not.toHaveBeenCalled()
  })
})
