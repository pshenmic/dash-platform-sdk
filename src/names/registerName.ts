import convertToHomographSafeChars from '../utils/convertToHomographSafeChars.js'
import {
  IdentityWASM,
  PlatformVersionLike,
  PlatformVersionWASM,
  PrefundedVotingBalanceWASM,
  PrivateKeyWASM
} from 'pshenmic-dpp'
import { GRPCPool } from '../grpcConnectionPool.js'
import { QuorumKeyProvider } from '../quorumKeyProvider.js'
import getRandomBytes from '../utils/getRandomBytes.js'
import sha256 from '../utils/sha256.js'
import createDocument from '../documents/create.js'
import createStateTransition from '../documents/createStateTransition.js'
import getIdentityContractNonce from '../identities/getIdentityContractNonce.js'
import broadcast from '../stateTransitions/broadcast.js'
import waitForStateTransitionResult from '../stateTransitions/waitForStateTransitionResult.js'
import testNameContested from './testNameContested.js'
import getProtocolVersion from '../node/getProtocolVersion.js'
import { DPNS_DATA_CONTRACT_ID } from '../constants.js'

async function sha256d (input: Uint8Array): Promise<Uint8Array> {
  return await sha256(await sha256(input)) as Uint8Array
}

export default async function registerName (grpcPool: GRPCPool, quorumKeyProvider: QuorumKeyProvider, name: string, identity: IdentityWASM, privateKey: PrivateKeyWASM, preorderSalt?: Uint8Array, platformVersion?: PlatformVersionLike): Promise<Uint8Array | undefined> {
  const [identityPublicKey] = identity.getPublicKeys().filter(identityPublicKey => identityPublicKey.getPublicKeyHash() === privateKey.getPublicKeyHash())

  if (identityPublicKey == null) {
    throw new Error('Private key does not match the identity')
  }

  if (identityPublicKey.securityLevel !== 'HIGH' && identityPublicKey.purpose !== 'AUTHENTICATION') {
    throw new Error('Wrong private key, must be from AUTHENTICATION HIGH identity public key')
  }

  if (preorderSalt != null && preorderSalt.length !== 32) {
    throw new Error('Preorder salt must be 32 bytes length')
  }

  const [label, parentDomainName] = name.split('.')

  const normalizedParentDomainName = convertToHomographSafeChars(parentDomainName)
  const normalizedLabel = convertToHomographSafeChars(label)

  const normalizedFullDomainName = `${normalizedLabel}.${normalizedParentDomainName}`

  const identityContractNonce = await getIdentityContractNonce(grpcPool, quorumKeyProvider, identity.id, DPNS_DATA_CONTRACT_ID)

  // document ids are generated differently by the protocol versions, so the documents are created with the one of the network
  const documentPlatformVersion = platformVersion ?? await getProtocolVersion(grpcPool, quorumKeyProvider)

  const isV3 = Number(documentPlatformVersion) >= PlatformVersionWASM.PLATFORM_V15
  const normalizedNameBytes = new TextEncoder().encode(normalizedFullDomainName)

  let salt: Uint8Array | undefined
  let preorderData: Record<string, unknown>

  if (isV3) {
    preorderData = {
      ownerNameHash: await sha256d(new Uint8Array([
        ...identity.id.bytes(),
        ...normalizedNameBytes
      ])),
      nameHash: await sha256d(normalizedNameBytes)
    }
  } else {
    salt = preorderSalt ?? getRandomBytes(32)

    preorderData = {
      saltedDomainHash: await sha256d(new Uint8Array([
        ...salt,
        ...normalizedNameBytes
      ]))
    }
  }

  // skip preorder if salt of existing preorder is provided
  const skipPreorder = !isV3 && preorderSalt != null
  const domainNonce = identityContractNonce + BigInt(skipPreorder ? 1 : 2)

  // salt is exposed in the error only once preorder exists (passed in or its broadcast accepted),
  // so registration can be retried with it without creating (and paying for) a new preorder
  let preorderSent = skipPreorder

  try {
    // 1. Create preorder document
    if (!skipPreorder) {
      const preorderDocument = createDocument(DPNS_DATA_CONTRACT_ID, 'preorder', preorderData, identity.id.base58(), identityContractNonce + BigInt(1), undefined, undefined, documentPlatformVersion)
      const preorderStateTransition = createStateTransition(preorderDocument, 'create', { identityContractNonce: identityContractNonce + BigInt(1) })
      await preorderStateTransition.sign(privateKey, identityPublicKey)

      await broadcast(grpcPool, preorderStateTransition)
      preorderSent = true

      // wait for state transition confirmation before next broadcast
      await waitForStateTransitionResult(grpcPool, quorumKeyProvider, preorderStateTransition)
    }

    // 2. Create domain document
    const domainData = {
      label,
      normalizedLabel,
      parentDomainName,
      normalizedParentDomainName,
      ...(salt != null ? { preorderSalt: salt } : {}),
      records: {
        identity: identity.id.bytes()
      },
      subdomainRules: {
        allowSubdomains: false
      }
    }

    const domainDocument = createDocument(DPNS_DATA_CONTRACT_ID, 'domain', domainData, identity.id.base58(), domainNonce, undefined, undefined, documentPlatformVersion)
    const domainStateTransition = createStateTransition(domainDocument, 'create', {
      identityContractNonce: domainNonce,
      // @ts-expect-error
      prefundedVotingBalance:
        testNameContested(normalizedLabel)
          ? new PrefundedVotingBalanceWASM('parentNameAndLabel', 10_000_000_000n)
          : undefined
    })
    await domainStateTransition.sign(privateKey, identityPublicKey)

    await broadcast(grpcPool, domainStateTransition)

    // wait for the domain too, so the next transition reads a nonce past it
    await waitForStateTransitionResult(grpcPool, quorumKeyProvider, domainStateTransition)
  } catch (e) {
    if (preorderSent && salt != null && e instanceof Error) {
      Object.assign(e, { preorderSalt: salt })
    }

    throw e
  }

  return salt
}
