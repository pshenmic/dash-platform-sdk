import {
  DocumentWASM,
  IdentityWASM,
  PlatformVersionLike,
  PlatformVersionWASM,
  PrivateKeyWASM
} from 'pshenmic-dpp'
import { GRPCPool } from '../grpcConnectionPool.js'
import { QuorumKeyProvider } from '../quorumKeyProvider.js'
import createDocument from '../documents/create.js'
import createStateTransition from '../documents/createStateTransition.js'
import getIdentityContractNonce from '../identities/getIdentityContractNonce.js'
import broadcast from '../stateTransitions/broadcast.js'
import waitForStateTransitionResult from '../stateTransitions/waitForStateTransitionResult.js'
import getProtocolVersion from '../node/getProtocolVersion.js'
import convertToHomographSafeChars from '../utils/convertToHomographSafeChars.js'
import getNamePublicKey from '../utils/getNamePublicKey.js'
import { DPNS_DATA_CONTRACT_ID } from '../constants.js'

export default async function tombstoneName (
  grpcPool: GRPCPool,
  quorumKeyProvider: QuorumKeyProvider,
  name: string,
  identity: IdentityWASM,
  privateKey: PrivateKeyWASM,
  platformVersion?: PlatformVersionLike
): Promise<DocumentWASM> {
  const identityPublicKey = getNamePublicKey(identity, privateKey)
  const documentPlatformVersion = platformVersion ?? await getProtocolVersion(grpcPool, quorumKeyProvider)

  if (Number(documentPlatformVersion) < PlatformVersionWASM.PLATFORM_V15) {
    throw new Error('Giving up a DPNS name requires protocol version 15')
  }

  const [label, parentDomainName] = name.split('.')
  const normalizedLabel = convertToHomographSafeChars(label)
  const normalizedParentDomainName = convertToHomographSafeChars(parentDomainName)

  const identityContractNonce = await getIdentityContractNonce(grpcPool, quorumKeyProvider, identity.id, DPNS_DATA_CONTRACT_ID) + BigInt(1)

  const tombstone = createDocument(
    DPNS_DATA_CONTRACT_ID,
    'tombstone',
    {
      normalizedLabel,
      normalizedParentDomainName
    },
    identity.id.base58(),
    identityContractNonce,
    undefined,
    undefined,
    documentPlatformVersion
  )

  const stateTransition = createStateTransition(tombstone, 'create', { identityContractNonce })
  await stateTransition.sign(privateKey, identityPublicKey)

  await broadcast(grpcPool, stateTransition)
  await waitForStateTransitionResult(grpcPool, quorumKeyProvider, stateTransition)

  return tombstone
}
