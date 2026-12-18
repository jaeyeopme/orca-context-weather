import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPublicKey, verify } from 'node:crypto'

const transcript = Buffer.alloc(32, 7).toString('base64')
const message = (purpose, hash) => Buffer.concat([Buffer.from(purpose), hash])
const signed = (text, publicKeyB64, signature) => verify(null, text,
  createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(publicKeyB64, 'base64').toString('base64url') }, format: 'jwk' }), signature)

// A fresh copy of the module, as after a start of the worker, against a fake Orca. `calls` is what it was asked to do.
// What is in `fails` is refused. An offer opens its port to the network, here on another port, as when the one it had is taken meanwhile.
async function setUp({ endpoint = 'ws://0.0.0.0:6768', devices = [], registers = true, saved, fails = [] } = {}) {
  const { hereConnection } = await import('./pairing.mjs?' + Math.random())
  const calls = [], store = { device: saved }, registered = {}
  const c = {
    readMetadata: () => ({ transports: [{ kind: 'unix' }, { kind: 'websocket', endpoint }] }),
    sendRequest: async (_, method, params) => {
      calls.push(method)
      if (fails.includes(method)) return { ok: false, error: { code: 'busy' } }
      if (method === 'pairing.createOffer' && endpoint.includes('127.0.0.1')) endpoint = 'ws://0.0.0.0:6770'
      return { ok: true, result: method === 'pairing.listDevices' ? { devices }
        : method === 'pairing.createOffer' ? (assert.equal(params.scope, 'runtime'), { available: true, pairingUrl: 'url', deviceId: 'row' }) : { params } }
    },
    readOffer: () => ({ deviceToken: 'token', publicKeyB64: 'host' }),
    proof: message,
  }
  const open = (_, connection) => {
    assert.equal(connection.endpoint, endpoint.replace('0.0.0.0', '127.0.0.1'))
    assert.deepEqual(connection.credential, { kind: 'token', deviceToken: 'token' })
    return { ready: Promise.resolve(), close() {}, transcript: () => transcript, call: async (method, params) => {
      calls.push(method)
      if (!registers) throw new Error('bad_proof')
      Object.assign(registered, params)
      return { deviceId: 'keyed' }
    } }
  }
  const secrets = { get: async () => store.device, set: async value => { store.device = value } }
  return { connect: () => hereConnection(c, secrets, open), calls, store, registered }
}

test('a device named Context Weather is made once, then signs in with its own key', async () => {
  const { connect, calls, registered } = await setUp()
  const first = await connect()
  assert.deepEqual(calls, ['pairing.listDevices', 'pairing.createOffer', 'pairing.registerDeviceKey'])
  assert.equal(registered.deviceLabel, 'Context Weather')
  assert.ok(signed(message('register', Buffer.from(transcript, 'base64')), registered.devicePublicKeyB64, Buffer.from(registered.deviceProofB64, 'base64')))
  const again = await connect()
  assert.equal(calls.length, 3)
  for (const { endpoint, hostPublicKeyB64, credential } of [first, again]) {
    assert.deepEqual([endpoint, hostPublicKeyB64, credential.deviceId], ['ws://127.0.0.1:6768', 'host', 'keyed'])
    assert.ok(signed(Buffer.from('to sign'), registered.devicePublicKeyB64, await credential.sign(Buffer.from('to sign'))))
  }
})

test("a device is also made where Orca's port was closed to the network, and follows the port; one there is used as it is", async () => {
  const { connect, calls } = await setUp({ endpoint: 'ws://127.0.0.1:6768' })
  assert.equal((await connect()).endpoint, 'ws://127.0.0.1:6770')
  assert.deepEqual(calls, ['pairing.listDevices', 'pairing.createOffer', 'pairing.registerDeviceKey'])
  const made = await setUp({ endpoint: 'ws://127.0.0.1:6768', saved: { key: 'k', host: 'host', deviceId: 'keyed' } })
  assert.equal((await made.connect()).endpoint, 'ws://127.0.0.1:6768')
  assert.deepEqual(made.calls, [])
})

test("the user's own unused link is left alone, and the device made once it is used", async () => {
  const link = { scope: 'runtime', lastSeenAt: null }
  const { connect, calls } = await setUp({ devices: [link] })
  await assert.rejects(connect(), /unused remote access link/)
  assert.deepEqual(calls, ['pairing.listDevices'])
  link.lastSeenAt = 1
  assert.equal((await connect()).credential.deviceId, 'keyed')
})

test('a try that fails before its offer is repeated, one whose offer fails is not', async () => {
  const fails = ['pairing.listDevices'], { connect, calls } = await setUp({ fails })
  await assert.rejects(connect(), /listDevices: busy/)
  fails[0] = 'pairing.createOffer'
  await assert.rejects(connect(), /createOffer: busy/)
  fails.pop()
  await assert.rejects(connect(), /createOffer: busy/)
  assert.deepEqual(calls, ['pairing.listDevices', 'pairing.listDevices', 'pairing.createOffer'])
})

test('a try that fails leaves no device and is not repeated', async () => {
  const { connect, calls, store } = await setUp({ registers: false })
  await assert.rejects(connect(), /bad_proof/)
  await assert.rejects(connect(), /bad_proof/)
  assert.deepEqual(calls, ['pairing.listDevices', 'pairing.createOffer', 'pairing.registerDeviceKey', 'pairing.revokeDevice'])
  assert.equal(store.device.deviceId, undefined)
})

test('a revoked device is not replaced', async () => {
  const { connect, calls } = await setUp({ saved: { key: 'k', host: 'host', deviceId: 'keyed' } });
  (await connect()).refused()
  await assert.rejects(connect(), /was revoked/)
  assert.deepEqual(calls, [])
})
