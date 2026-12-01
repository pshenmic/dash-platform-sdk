import {
  DataContractWASM,
  IdentifierWASM,
  IdentityWASM,
  PlatformVersionLike,
  PlatformVersionWASM,
  PrivateKeyWASM
} from 'pshenmic-dpp'
import { GRPCPool } from '../grpcConnectionPool.js'
import { QuorumKeyProvider } from '../quorumKeyProvider.js'
import query from '../documents/query.js'
import createStateTransition from '../documents/createStateTransition.js'
import getIdentityContractNonce from '../identities/getIdentityContractNonce.js'
import broadcast from '../stateTransitions/broadcast.js'
import waitForStateTransitionResult from '../stateTransitions/waitForStateTransitionResult.js'
import getProtocolVersion from '../node/getProtocolVersion.js'
import convertToHomographSafeChars from '../utils/convertToHomographSafeChars.js'
import testNameContested from './testNameContested.js'
import getNamePublicKey from '../utils/getNamePublicKey.js'
import { DPNS_DATA_CONTRACT_ID } from '../constants.js'

export default async function deleteName (
  grpcPool: GRPCPool,
  quorumKeyProvider: QuorumKeyProvider,
  name: string,
  identity: IdentityWASM,
  privateKey: PrivateKeyWASM,
  contract: DataContractWASM,
  platformVersion?: PlatformVersionLike,
): Promise<IdentifierWASM> {
  const identityPublicKey = getNamePublicKey(identity, privateKey)
  const protocolVersion = platformVersion ?? await getProtocolVersion(grpcPool, quorumKeyProvider)

  if (Number(protocolVersion) < PlatformVersionWASM.PLATFORM_V15) {
    throw new Error('Giving up a DPNS name requires protocol version 15')
  }

  const [label, parentDomainName] = name.split('.')
  const normalizedLabel = convertToHomographSafeChars(label)
  const normalizedParentDomainName = convertToHomographSafeChars(parentDomainName)

  if (testNameContested(normalizedLabel)) {
    throw new Error('Contested DPNS name can not be deleted, tombstone it instead')
  }

  const [domain] = await query(
    grpcPool,
    quorumKeyProvider,
    contract,
    'domain',
    [
      ['normalizedParentDomainName', '==', normalizedParentDomainName],
      ['normalizedLabel', '==', normalizedLabel]
    ],
    [],
    1
  )

  if (domain == null) {
    throw new Error(`DPNS name ${name} is not registered`)
  }

  if (domain.ownerId.base58() !== identity.id.base58()) {
    throw new Error('Identity does not own this DPNS name')
  }

  const identityContractNonce = await getIdentityContractNonce(grpcPool, quorumKeyProvider, identity.id, DPNS_DATA_CONTRACT_ID) + BigInt(1)

  const stateTransition = createStateTransition(domain, 'delete', { identityContractNonce })
  await stateTransition.sign(privateKey, identityPublicKey)

  await broadcast(grpcPool, stateTransition)
  await waitForStateTransitionResult(grpcPool, quorumKeyProvider, stateTransition)

  return domain.id
}
