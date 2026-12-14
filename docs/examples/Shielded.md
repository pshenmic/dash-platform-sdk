# Shielded

The shielded (Orchard/Halo 2) pool lets you keep balances and transfers private: spends reveal neither recipient nor amount, and the network only sees nullifiers and note commitments.

The SDK wraps the `dash-platform-shielded` proving module. It is a separate package, install it next to the SDK:

```bash
npm install dash-platform-shielded
```

## Setup

Construct `DashPlatformShielded` and pass it to the SDK. Importing the package loads nothing, but constructing it loads the proving module (native Node-API addon on Node, threaded wasm in browsers). In a browser the wasm prover requires cross-origin isolation (`SharedArrayBuffer`).

```javascript
import { DashPlatformSDK } from 'dash-platform-sdk'
import { DashPlatformShielded } from 'dash-platform-shielded'

const sdk = new DashPlatformSDK({
  network: 'testnet',
  shielded: new DashPlatformShielded()
})

// Builds the Halo 2 proving key (takes a few seconds on first use).
// Required before createStateTransition; call it once and reuse the builder.
await sdk.shielded.init()
```

It can also be enabled after construction:

```javascript
sdk.setShielded(new DashPlatformShielded())

await sdk.shielded.init()
```

Shielded pool queries and transitions throw if no `DashPlatformShielded` instance was passed.

## Derive a shielded address

Shielded addresses are derived from a BIP-39 seed via ZIP-32 (`m/32'/coinType'/account'`). The SDK picks the SLIP-44 coin type from the network: `5` for mainnet, `1` for testnets.

```javascript
const seed = sdk.keyPair.mnemonicToSeed(mnemonic)

const orchardAddress = sdk.keyPair.deriveShieldedAddress(seed, 'testnet', 0)

console.log(orchardAddress.toBech32m('testnet')) // tdash1... recipient address
```

Parse an address received from someone else:

```javascript
import { OrchardAddressWASM } from 'dash-platform-shielded'

const recipient = OrchardAddressWASM.fromBech32m('tdash1...')
```

The outgoing viewing key (OVK) is used to recover notes you sent. Pass it as `senderOvk` on deposits so the sender can scan its outgoing notes later:

```javascript
const senderOvk = sdk.keyPair.deriveShieldedOutgoingViewingKey(seed, 'testnet', 0)
```

## Query the pool

All queries read the credit shielded pool by default. Pass a `tokenIdentifier` as an optional last argument to read a token's shielded pool instead.

### Notes count

The number of leaves in the note commitment tree. Useful to size a note scan and as the denominator for sync progress.

```javascript
const count = await sdk.shielded.getShieldedNotesCount()

console.log(count) // bigint
```

### Pool state

The total balance held in the shielded pool, in credits.

```javascript
const totalBalance = await sdk.shielded.getShieldedPoolState()

console.log(totalBalance) // bigint
```

### Anchors

Valid anchors are the note commitment tree roots currently accepted by the pool.

```javascript
const anchors = await sdk.shielded.getShieldedAnchors()

console.log(anchors) // Uint8Array[]
```

The most recent one:

```javascript
const anchor = await sdk.shielded.getMostRecentShieldedAnchor()

console.log(anchor) // Uint8Array
```

### Encrypted notes

Fetches a batch of notes starting from `startIndex` (up to 8192 per query). Each note carries the nullifier, note commitment (`cmx`), encrypted payload and value commitment (`cvNet`).

```javascript
const notes = await sdk.shielded.getShieldedEncryptedNotes(0n, 100)

for (const note of notes) {
  console.log(note.nullifier, note.cmx, note.encryptedNote, note.cvNet)
}
```

Paginate a full scan with `startIndex` and `count`.

### Nullifiers

Checks whether the given nullifiers have already been spent.

```javascript
const statuses = await sdk.shielded.getShieldedNullifiers(notes.map(note => note.nullifier))

for (const status of statuses) {
  console.log(status.nullifier, status.isSpent)
}
```

## Recover spendable notes

Fetch the full on-chain note set first. The commitment tree is rebuilt from every leaf, so a scan has to start at index `0`, not at the notes you already know about:

```javascript
const pageSize = 8192
const count = Number(await sdk.shielded.getShieldedNotesCount() ?? 0n)

const allNotes = []

for (let start = 0; start < count; start += pageSize) {
  const batch = await sdk.shielded.getShieldedEncryptedNotes(
    BigInt(start),
    Math.min(pageSize, count - start)
  )

  allNotes.push(...batch)
}
```

Trial-decrypt the set with the viewing key derived from the seed. Only notes addressed to the wallet are returned, each with its global leaf position (`index`):

```javascript
const recovered = sdk.shielded.recoverNotes(allNotes, seed, 0)

console.log(recovered.map(note => note.index))
```

Drop the already spent ones:

```javascript
const statuses = await sdk.shielded.getShieldedNullifiers(recovered.map(note => note.nullifier))

const spent = new Set(
  statuses
    .filter(status => status.isSpent)
    .map(status => sdk.utils.bytesToHex(status.nullifier))
)

const unspent = recovered.filter(note => !spent.has(sdk.utils.bytesToHex(note.nullifier)))
```

Witness the unspent notes against the rebuilt tree. This returns the spend inputs and the shared anchor required by every spend transition:

```javascript
const { spends, anchor } = sdk.shielded.buildSpendableNotes(allNotes, unspent)
```

`spends` and `anchor` are passed to `shieldedTransfer`, `shieldedTransferMulti`, `unshield`, `shieldedWithdrawal`, `identityCreateFromShieldedPool` and `privateDocumentCreateFromShieldedPool`.

## Create a state transition

`sdk.shielded.createStateTransition(type, params)` proves the transition and returns a ready-to-broadcast `StateTransitionWASM`. The signatures it needs are produced from the keys in `params`, so no extra `sign()` call is needed.

| Type | Direction |
|---|---|
| `shield` | Platform addresses -> pool |
| `shieldFromAssetLock` | Core asset lock -> pool |
| `shieldFromIdentity` | Identity balance -> pool |
| `shieldedTransfer` | Pool -> pool, one recipient |
| `shieldedTransferMulti` | Pool -> pool, several recipients |
| `unshield` | Pool -> Platform address |
| `shieldedWithdrawal` | Pool -> Core L1 address |
| `identityCreateFromShieldedPool` | Pool -> new identity |
| `privateDocumentCreateFromShieldedPool` | Pool -> private document entries (protocol v15+) |

Single-recipient transitions accept an optional `memo` (UTF-8 string) or `paymentRef` (1-32 bytes, protocol v15); the two are mutually exclusive and default to an empty memo. `shieldedTransferMulti` carries a memo per output instead, and `privateDocumentCreateFromShieldedPool` takes none.

### Shield from Platform addresses

`privateKeys` holds one private key per input address; the builder uses them to sign the transparent witnesses.

```javascript
import {
  AddressFundsFeeStrategyStepWASM,
  InputAddressWASM
} from 'dash-platform-sdk'

const stateTransition = await sdk.shielded.createStateTransition('shield', {
  recipient, // Orchard address receiving the note
  shieldAmount: 100000000n,
  inputs: [new InputAddressWASM(platformAddress, 0, 150000000n)],
  privateKeys: [addressPrivateKey],
  feeStrategy: [AddressFundsFeeStrategyStepWASM.DeductFromInput(0)],
  userFeeIncrease: 0,
  memo: 'deposit'
})
```

### Shield from an asset lock

The asset lock private key signs the transition.

```javascript
const stateTransition = await sdk.shielded.createStateTransition('shieldFromAssetLock', {
  recipient,
  shieldAmount: 100000000n,
  assetLockProof, // AssetLockProofWASM
  privateKey: assetLockPrivateKey,
  dummyOutputs: 0,
  memo: 'deposit'
})
```

### Shield from an identity

The identity must hold a `TRANSFER` key; its private key signs the transition.

```javascript
const identity = await sdk.identities.getIdentityByIdentifier(identityId)
const nonce = await sdk.identities.getIdentityNonce(identityId)

const stateTransition = await sdk.shielded.createStateTransition('shieldFromIdentity', {
  identity,
  recipient,
  shieldAmount: 100000000n,
  nonce,
  signingKey, // IdentityPublicKeyWASM, TRANSFER purpose
  privateKey: signingKeyPrivateKey,
  userFeeIncrease: 0,
  memo: 'deposit'
})
```

### Shielded transfer

`seed`, `coinType` and `account` derive the spend authority for the notes in `spends`. Pass `coinType: 5` on mainnet and `coinType: 1` on testnet.

```javascript
const stateTransition = await sdk.shielded.createStateTransition('shieldedTransfer', {
  spends,
  recipient,
  transferAmount: 1000000n,
  changeAddress: orchardAddress, // receives the shielded change note
  seed,
  coinType: 1,
  account: 0,
  anchor,
  memo: 'invoice 42'
})
```

### Shielded transfer to several recipients

Each output carries its own amount and memo. A memo is `ShieldedMemoWASM` bytes, so encode it the same way the single-recipient builders do:

```javascript
import { ShieldedOutputWASM } from 'dash-platform-shielded'
import { ShieldedMemoWASM } from 'pshenmic-dpp'

const outputs = [
  new ShieldedOutputWASM(recipientA, 500000n, ShieldedMemoWASM.fromString('first').toBytes()),
  new ShieldedOutputWASM(recipientB, 500000n, ShieldedMemoWASM.empty().toBytes())
]

const stateTransition = await sdk.shielded.createStateTransition('shieldedTransferMulti', {
  spends,
  outputs,
  changeAddress: orchardAddress,
  seed,
  coinType: 1,
  account: 0,
  anchor
})
```

### Unshield

Moves credits from the pool to a Platform address.

```javascript
const stateTransition = await sdk.shielded.createStateTransition('unshield', {
  spends,
  outputAddress: 'tdash1kzg5azscav69z7m6dfzr9ner0a5vt7pn9ca4sz8d',
  unshieldAmount: 1000000n,
  changeAddress: orchardAddress,
  seed,
  coinType: 1,
  account: 0,
  anchor,
  memo: 'change'
})
```

### Withdraw to Core

Moves credits from the pool to a Core (L1) address. Use a live fee estimate for `coreFeePerByte`, not a fixed value.

```javascript
import { CoreScriptWASM } from 'dash-platform-sdk'
import { base58 } from '@scure/base'

const coreAddress = 'yjHVQ3dj37UJwXFmvMTKR9ZVfoJSc3opTD'
const outputScript = CoreScriptWASM.newP2PKH(base58.decode(coreAddress).slice(1, 21))

const stateTransition = await sdk.shielded.createStateTransition('shieldedWithdrawal', {
  spends,
  withdrawalAmount: 1000000n,
  outputScript,
  coreFeePerByte: 1,
  pooling: 'Standard', // 'Standard' | 'Never' | 'IfAvailable'
  changeAddress: orchardAddress,
  seed,
  coinType: 1,
  account: 0,
  anchor,
  memo: 'withdrawal'
})
```

### Create an identity

Funds a brand-new identity from the pool. `denomination` must match the fixed identity-creation denomination of the pool. `privateKeys` holds one private key per public key, in the same order, and signs that key's proof of possession.

```javascript
const identityPublicKeyInCreation = {
  id: 0,
  purpose: Purpose.AUTHENTICATION,
  securityLevel: SecurityLevel.MASTER,
  keyType: KeyType.ECDSA_SECP256K1,
  readOnly: false,
  data: identityPrivateKey.getPublicKey().bytes()
}

const stateTransition = await sdk.shielded.createStateTransition('identityCreateFromShieldedPool', {
  publicKeys: [identityPublicKeyInCreation],
  privateKeys: [identityPrivateKey],
  denomination: 10000000000n,
  sendToAddressOnCreationFailure: platformAddress,
  spends,
  changeAddress: orchardAddress,
  seed,
  coinType: 1,
  account: 0,
  anchor,
  memo: 'identity'
})
```

### Create private document entries

Private documents (protocol v15+) are created without an identity signature: the contract, document type, entries and the fee are bound into the bundle's sighash. Seal each entry first with `sealPrivateDocumentEntry`:

- the sender needs an enabled `ECDSA_SECP256K1` `ENCRYPTION` key
- the recipient needs an enabled `ECDSA_SECP256K1` `DECRYPTION` or `ENCRYPTION` key
- `auth` is `'anonymous'` (default) or `'deniableMac'`
- the entry is exactly the document type's `private.entrySize` bytes

```javascript
const contract = await sdk.dataContracts.getDataContractByIdentifier(dataContractId)
const sender = await sdk.identities.getIdentityByIdentifier(senderId)
const recipientIdentity = await sdk.identities.getIdentityByIdentifier(recipientId)

const entry = sdk.shielded.sealPrivateDocumentEntry(
  contract,
  'note',
  { message: 'hello' },
  sender,
  senderEncryptionKeyId,
  senderEncryptionPrivateKey,
  recipientIdentity,
  recipientKeyId
)

const stateTransition = await sdk.shielded.createStateTransition('privateDocumentCreateFromShieldedPool', {
  spends,
  dataContractId,
  documentTypeName: 'note',
  entries: [entry], // 1 to 16 entries, each entrySize bytes
  changeAddress: orchardAddress,
  seed,
  coinType: 1,
  account: 0,
  anchor
})
```

Open an entry with the recipient's secret keys (tried in order). Returns `null` when none of them opens it:

```javascript
const properties = sdk.shielded.openPrivateDocumentEntry(
  contract,
  'note',
  entry,
  recipientIdentity,
  [recipientDecryptionPrivateKey]
)

console.log(properties) // { message: 'hello' } or null
```

The sender can recover an entry it sealed with its encryption key:

```javascript
const sent = sdk.shielded.recoverSentPrivateDocumentEntry(
  contract,
  'note',
  entry,
  senderEncryptionPrivateKey
)
```

## Broadcast

```javascript
await sdk.stateTransitions.broadcast(stateTransition)
await sdk.stateTransitions.waitForStateTransitionResult(stateTransition)
```

More detailed usage can be seen in `test/unit/Shielded.spec.ts`.
