// The plugin's own device on this machine's Orca, which subscriptions need: its local socket takes calls only.
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto'
import { dataDir } from './cache.mjs'

const LABEL = 'Context Weather'
// Generous: a device whose offer came too late for us would stay in Orca as an unused link.
const TIMEOUT_MS = 30_000

// Why there is no device, until the next start: the user revoked it, or a try failed after its offer, each of which leaves a notice in Orca.
let given
const giveUp = why => (given = new Error(why, { cause: 'given up' }))

// Where Orca's WebSocket is now. Read anew each time: another start, or opening the port to the network, can move it.
function endpointOf(c) {
  const at = new URL(c.readMetadata(dataDir()).transports.find(t => t.kind === 'websocket')?.endpoint ?? 'ws://none')
  if (!at.port) throw new Error('it has no WebSocket')
  return `ws://${at.hostname === '0.0.0.0' ? '127.0.0.1' : at.hostname}:${at.port}`
}

// How to reach this machine's Orca (as `open` takes it). `secrets`: { get(), set(value) } of the plugin's encrypted store.
export async function hereConnection(c, secrets, open) {
  if (given) throw given
  let device = await secrets.get()
  if (!device?.deviceId) device = await makeDevice(c, secrets, open)
  return {
    endpoint: endpointOf(c), hostPublicKeyB64: device.host,
    credential: { kind: 'device-key', deviceId: device.deviceId, sign: async message => sign(null, message, createPrivateKey(device.key)) },
    refused: () => giveUp('its device "Context Weather" was revoked; remove the plugin and install it again to make another'),
  }
}

// What `orca pair` does, then a key of its own in place of the pairing's token: only a key's device can have a name.
// Orca opens its port to the network for this, and keeps it open while the device exists: the owner's decision, told in the README.
async function makeDevice(c, secrets, open) {
  const meta = c.readMetadata(dataDir())
  const call = async (method, params) => {
    const reply = await c.sendRequest(meta, method, params, TIMEOUT_MS)
    if (!reply.ok) throw new Error(`${method}: ${reply.error?.code ?? 'failed'}`)
    return reply.result
  }
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const key = privateKey.export({ type: 'pkcs8', format: 'pem' })
  // First, as without a store every start would make another device.
  await secrets.set({ key })
  // Orca would hand out the user's unused link again instead of a new one.
  const { devices } = await call('pairing.listDevices')
  if (devices.some(d => d.scope === 'runtime' && !d.lastSeenAt)) throw new Error('an unused remote access link of yours is open; use or revoke it')
  let offer, link
  try {
    offer = await call('pairing.createOffer', { scope: 'runtime', address: '127.0.0.1' })
    if (!offer.available) throw new Error('it made no device: ' + offer.reason)
    const { deviceToken, publicKeyB64: host } = c.readOffer(offer.pairingUrl)
    link = open(c, { endpoint: endpointOf(c), hostPublicKeyB64: host, credential: { kind: 'token', deviceToken } })
    await link.ready
    const { deviceId } = await link.call('pairing.registerDeviceKey', {
      devicePublicKeyB64: Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64'),
      deviceProofB64: sign(null, c.proof('register', Buffer.from(link.transcript(), 'base64')), privateKey).toString('base64'),
      deviceLabel: LABEL,
    })
    const device = { key, host, deviceId }
    await secrets.set(device)
    return device
  } catch (err) {
    if (offer?.available) await call('pairing.revokeDevice', { deviceId: offer.deviceId }).catch(() => {})
    throw giveUp(err.message)
  } finally { link?.close() }
}
