import { createHash } from 'node:crypto'
import {
  BatchTransitionWASM,
  DocumentTransitionWASM,
  DocumentWASM,
  IdentifierWASM,
  PlatformVersionWASM,
  PrivateKeyWASM,
  StateTransitionWASM
} from 'pshenmic-dpp'

import broadcast from '../../src/stateTransitions/broadcast.js'
import waitForStateTransitionResult from '../../src/stateTransitions/waitForStateTransitionResult.js'
import registerName from '../../src/names/registerName.js'
import { DashPlatformSDK } from '../../src/DashPlatformSDK.js'
import { DPNS_DATA_CONTRACT_ID } from '../../src/constants.js'
import sleep from '../../src/utils/sleep.js'

jest.mock('../../src/stateTransitions/waitForStateTransitionResult')
jest.mock('../../src/stateTransitions/broadcast')
jest.mock('../../src/utils/sleep')

let sdk: DashPlatformSDK

const sha256d = (data: Uint8Array): Uint8Array => {
  const first = createHash('sha256').update(data).digest()
  return new Uint8Array(createHash('sha256').update(first).digest())
}

const transitionOf = (stateTransition: StateTransitionWASM): DocumentTransitionWASM =>
  BatchTransitionWASM.fromStateTransition(stateTransition).transitions[0].toTransition() as DocumentTransitionWASM

const broadcastedTransitions = (): DocumentTransitionWASM[] =>
  jest.mocked(broadcast).mock.calls.map(([, stateTransition]) => transitionOf(stateTransition))

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex')

describe('DPNS names', () => {
  const fullName = 'test-identity-050.dash'
  const identityId = 'CKKYnVeKoxCbvuEhiT6MDoQaRyXgDECwtxoKL5cqucZE'
  const privateKey = PrivateKeyWASM.fromWIF('XERm528aQWJ3hzEcb79KMQKewbSSJQtni3fWHbu75wDxg6xg6AA3')

  beforeAll(async () => {
    sdk = new DashPlatformSDK({ network: 'testnet' })

    // @ts-expect-error
    sleep.mockReturnValue(Promise.resolve())
  })

  beforeEach(() => {
    jest.mocked(broadcast).mockReset()
    jest.mocked(waitForStateTransitionResult).mockReset()
  })

  test('should use the DPNS contract stored by the network', async () => {
    const contract = await sdk.dataContracts.getDataContractByIdentifier(DPNS_DATA_CONTRACT_ID)

    expect(contract.version).toEqual(3)
    expect(Object.keys(contract.getSchemas())).toEqual(expect.arrayContaining(['domain', 'preorder', 'tombstone']))
  })

  test('should be able to search names by DPNS name', async () => {
    const documents = await sdk.names.searchByName('xyz.dash')

    expect(documents?.length).toEqual(1)
    expect(documents[0]).toEqual(expect.any(DocumentWASM))
  })

  test('should be able to search names by identity', async () => {
    const documents = await sdk.names.searchByIdentity('36LGwPSXef8q8wpdnx4EdDeVNuqCYNAE9boDu5bxytsm')

    expect(documents?.length).toEqual(3)

    const [xyzDocument] = documents

    expect(xyzDocument.ownerId.base58()).toEqual('36LGwPSXef8q8wpdnx4EdDeVNuqCYNAE9boDu5bxytsm')
  })

  test('should register a name with the DPNS v3 contract', async () => {
    const salt = await sdk.names.registerName(fullName, identityId, privateKey)

    expect(salt).toBeUndefined()
    expect(broadcast).toHaveBeenCalledTimes(2)

    const [preorder, domain] = broadcastedTransitions()

    const normalizedName = new TextEncoder().encode('test-1dent1ty-050.dash')
    const ownerName = new Uint8Array([
      ...new IdentifierWASM(identityId).bytes(),
      ...normalizedName
    ])

    expect(preorder.documentTypeName).toEqual('preorder')
    expect(Object.keys(preorder.createTransition.data).sort()).toEqual(['nameHash', 'ownerNameHash'])
    expect(hex(preorder.createTransition.data.ownerNameHash)).toEqual(hex(sha256d(ownerName)))
    expect(hex(preorder.createTransition.data.nameHash)).toEqual(hex(sha256d(normalizedName)))

    expect(domain.documentTypeName).toEqual('domain')
    expect(domain.createTransition.data).not.toHaveProperty('preorderSalt')
    expect(domain.createTransition.data).toMatchObject({
      label: 'test-identity-050',
      normalizedLabel: 'test-1dent1ty-050',
      parentDomainName: 'dash',
      normalizedParentDomainName: 'dash',
      subdomainRules: {
        allowSubdomains: false
      }
    })
    expect(hex(domain.createTransition.data.records.identity)).toEqual(hex(new IdentifierWASM(identityId).bytes()))
  })

  test('should register a name with the DPNS v2 contract', async () => {
    const identity = await sdk.identities.getIdentityByIdentifier(identityId)

    const salt = await registerName(
      sdk.grpcPool,
      sdk.quorumKeyProvider,
      fullName,
      identity,
      privateKey,
      undefined,
      PlatformVersionWASM.PLATFORM_V14
    )

    expect(salt).toBeInstanceOf(Uint8Array)
    expect(salt).toHaveLength(32)
    expect(broadcast).toHaveBeenCalledTimes(2)

    const [preorder, domain] = broadcastedTransitions()

    const saltedDomainHash = sha256d(new Uint8Array([
      ...(salt as Uint8Array),
      ...new TextEncoder().encode('test-1dent1ty-050.dash')
    ]))

    expect(preorder.documentTypeName).toEqual('preorder')
    expect(hex(preorder.createTransition.data.saltedDomainHash)).toEqual(hex(saltedDomainHash))
    expect(hex(domain.createTransition.data.preorderSalt)).toEqual(hex(salt as Uint8Array))
  })

  test('should register a DPNS v2 name with existing preorder salt', async () => {
    const identity = await sdk.identities.getIdentityByIdentifier(identityId)
    const preorderSalt = new Uint8Array(32).fill(1)

    const salt = await registerName(
      sdk.grpcPool,
      sdk.quorumKeyProvider,
      fullName,
      identity,
      privateKey,
      preorderSalt,
      PlatformVersionWASM.PLATFORM_V14
    )

    expect(salt).toEqual(preorderSalt)
    expect(broadcast).toHaveBeenCalledTimes(1)
  })

  test('should not attach a preorder salt to DPNS v3 errors', async () => {
    jest.mocked(waitForStateTransitionResult).mockRejectedValueOnce(new Error('Timeout'))

    const error = await sdk.names.registerName(fullName, identityId, privateKey).catch(e => e)

    expect(error.message).toEqual('Timeout')
    expect(error.preorderSalt).toBeUndefined()
  })

  test('should expose the preorder salt in DPNS v2 errors', async () => {
    const identity = await sdk.identities.getIdentityByIdentifier(identityId)

    jest.mocked(waitForStateTransitionResult).mockRejectedValueOnce(new Error('Timeout'))

    const error = await registerName(
      sdk.grpcPool,
      sdk.quorumKeyProvider,
      fullName,
      identity,
      privateKey,
      undefined,
      PlatformVersionWASM.PLATFORM_V14
    ).catch(e => e)

    expect(error.message).toEqual('Timeout')
    expect(error.preorderSalt).toBeInstanceOf(Uint8Array)
    expect(error.preorderSalt.length).toEqual(32)
  })

  test('should not expose a preorder salt if the DPNS v3 preorder is refused', async () => {
    jest.mocked(broadcast).mockRejectedValueOnce(new Error('Refused'))

    const error = await sdk.names.registerName(fullName, identityId, privateKey).catch(e => e)

    expect(error.message).toEqual('Refused')
    expect(error.preorderSalt).toBeUndefined()
  })
})
