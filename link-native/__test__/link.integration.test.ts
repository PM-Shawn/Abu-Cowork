import { createHash, timingSafeEqual } from 'node:crypto'
import { createSocket } from 'node:dgram'
import { createRequire } from 'node:module'
import { beforeEach, describe, expect, it } from 'vitest'
import type { LinkEndpoint, LinkStream } from '..'

const native: typeof import('..') = createRequire(import.meta.url)('@abu/link-native')
const alpns = ['abu/1']
const directAddrs = ['127.0.0.1:27810']
const opts = { alpns, relayUrls: [], disableRelay: true }
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

it('rejects an invalid endpoint secret through the bind promise', async () => {
  await expect(native.LinkEndpoint.bind({ ...opts, secretKey: new Uint8Array(31) })).rejects.toThrow('32-byte')
})

async function receive(stream: LinkStream) {
  const hash = createHash('sha256')
  let size = 0
  for (;;) {
    const bytes = await stream.read(64 * 1024)
    if (bytes === null) return { size, digest: hash.digest('hex') }
    hash.update(bytes)
    size += bytes.length
  }
}

it('authenticates both endpoint IDs and transfers 16 MiB in each direction on loopback', async () => {
  const server = await native.LinkEndpoint.bind({ ...opts, secretKey: native.generateSecretKey(), bindPort: 27810 })
  const client = await native.LinkEndpoint.bind({ ...opts, secretKey: native.generateSecretKey() })
  try {
    const [outbound, inbound] = await Promise.all([
      client.connect(server.endpointId, 'abu/1', { directAddrs }), server.accept(),
    ])
    expect(server.endpointId).toMatch(/^[ybndrfg8ejkmcpqxot1uwisza345h769]{52}$/)
    expect(outbound.remoteEndpointId).toBe(server.endpointId)
    expect(inbound.remoteEndpointId).toBe(client.endpointId)
    expect([outbound.alpn, inbound.alpn]).toEqual(['abu/1', 'abu/1'])
    const stream = await outbound.openBi()
    const request = Buffer.alloc(16 * 1024 * 1024, 0x53)
    const response = Buffer.alloc(request.length, 0xa7)
    await Promise.all([
      (async () => {
        await stream.write(request)
        await stream.finish()
        expect(await receive(stream)).toEqual({ size: response.length, digest: digest(response) })
      })(),
      (async () => {
        const peer = await inbound.acceptBi()
        expect(await receive(peer)).toEqual({ size: request.length, digest: digest(request) })
        await peer.write(response)
        await peer.finish()
      })(),
    ])
    outbound.close(0, 'complete')
    inbound.close(0, 'complete')
  } finally {
    await Promise.all([server.close(), client.close()])
  }
  await expect(server.accept()).rejects.toThrow('EndpointClosed')
})

it('reports the code and reason the peer closed with', async () => {
  const server = await native.LinkEndpoint.bind({ ...opts, secretKey: native.generateSecretKey(), bindPort: 27816 })
  const client = await native.LinkEndpoint.bind({ ...opts, secretKey: native.generateSecretKey() })
  try {
    const [outbound, inbound] = await Promise.all([
      client.connect(server.endpointId, 'abu/1', { directAddrs: ['127.0.0.1:27816'] }), server.accept(),
    ])
    inbound.close(4002, 'device removed')
    expect(await outbound.closed()).toEqual({ code: 4002, reason: 'device removed' })
    expect(await inbound.closed()).toBeNull()
  } finally {
    await Promise.all([server.close(), client.close()])
  }
})

it('releases its port on close while it, its connections and their streams are still referenced', async () => {
  const first = await native.LinkEndpoint.bind({ ...opts, secretKey: native.generateSecretKey(), bindPort: 27814 })
  const client = await native.LinkEndpoint.bind({ ...opts, secretKey: native.generateSecretKey() })
  const id = first.endpointId
  const [outbound, inbound] = await Promise.all([
    client.connect(id, 'abu/1', { directAddrs: ['127.0.0.1:27814'] }), first.accept(),
  ])
  const stream = await outbound.openBi()
  await stream.write(utf8('x'))
  const peer = await inbound.acceptBi()
  expect(await peer.read(16)).toEqual(new Uint8Array(utf8('x')))
  await Promise.all([first.close(), client.close()])

  expect(first.endpointId).toBe(id)
  expect(inbound.remoteEndpointId).toBe(client.endpointId)
  expect(inbound.alpn).toBe('abu/1')
  await expect(first.connect(id, 'abu/1', { directAddrs: ['127.0.0.1:27814'] })).rejects.toThrow('EndpointClosed')
  await expect(inbound.acceptBi()).rejects.toThrow('EndpointClosed')
  await expect(peer.read(16)).rejects.toThrow('EndpointClosed')
  await expect(stream.write(utf8('y'))).rejects.toThrow('EndpointClosed')
  expect(await inbound.closed()).toBeNull()
  const second = await native.LinkEndpoint.bind({ ...opts, secretKey: native.generateSecretKey(), bindPort: 27814 })
  await second.close()
})

it('rejects a handshake with an unregistered ALPN', async () => {
  const server = await native.LinkEndpoint.bind({ ...opts, secretKey: native.generateSecretKey(), bindPort: 27811 })
  const client = await native.LinkEndpoint.bind({ ...opts, secretKey: native.generateSecretKey() })
  try {
    await expect(client.connect(server.endpointId, 'unregistered', { directAddrs: ['127.0.0.1:27811'] })).rejects.toThrow()
  } finally {
    await Promise.all([server.close(), client.close()])
  }
})

it('keeps the same accept pending across a rejected ALPN handshake', async () => {
  const server = await native.LinkEndpoint.bind({ ...opts, secretKey: native.generateSecretKey(), bindPort: 27812 })
  const client = await native.LinkEndpoint.bind({ ...opts, secretKey: native.generateSecretKey() })
  const address = { directAddrs: ['127.0.0.1:27812'] }
  try {
    const [inbound, outbound] = await Promise.all([
      server.accept(),
      (async () => {
        await expect(client.connect(server.endpointId, 'unregistered', address)).rejects.toThrow()
        return client.connect(server.endpointId, 'abu/1', address)
      })(),
    ])
    expect(inbound.remoteEndpointId).toBe(client.endpointId)
    expect(inbound.alpn).toBe('abu/1')
    outbound.close(0, 'complete')
  } finally {
    await Promise.all([server.close(), client.close()])
  }
})

describe('with a peer whose handshake never completes', () => {
  let server: LinkEndpoint
  let client: LinkEndpoint
  let stalledConnect: Promise<unknown>

  // The stalled peer reaches the server through a UDP relay that forwards its datagrams
  // and drops every reply, so the server holds a handshake that never finishes.
  beforeEach(async ({ onTestFinished }) => {
    server = await native.LinkEndpoint.bind({ ...opts, secretKey: native.generateSecretKey(), bindPort: 27813 })
    onTestFinished(() => server.close())
    client = await native.LinkEndpoint.bind({ ...opts, secretKey: native.generateSecretKey() })
    onTestFinished(() => client.close())
    const stalled = await native.LinkEndpoint.bind({ ...opts, secretKey: native.generateSecretKey() })
    const relay = createSocket('udp4')
    onTestFinished(() => { relay.close() })
    await new Promise<void>(resolve => relay.bind(27815, '127.0.0.1', resolve))
    const forwarded = new Promise<void>(resolve => {
      relay.on('message', (datagram, from) => {
        if (from.port === 27813) return
        relay.send(datagram, 27813, '127.0.0.1')
        resolve()
      })
    })
    stalledConnect = stalled.connect(server.endpointId, 'abu/1', { directAddrs: ['127.0.0.1:27815'] })
      .then(() => 'connected', (err: unknown) => err)
    onTestFinished(async () => {
      await stalled.close()
      expect(await stalledConnect).toBeInstanceOf(Error)
    })
    await forwarded
  })

  it('accepts the next peer within two seconds', { timeout: 2_000 }, async () => {
    const [inbound, outbound] = await Promise.all([
      server.accept(), client.connect(server.endpointId, 'abu/1', { directAddrs: ['127.0.0.1:27813'] }),
    ])
    expect(inbound.remoteEndpointId).toBe(client.endpointId)
    outbound.close(0, 'complete')
  })
})

const utf8 = (value: string) => Buffer.from(value, 'utf8')
function start(side: 'A' | 'B', password = '9QXAP4TB', channel = 'K7M2') {
  return native.spake2Start(side, utf8(password), utf8('abu-pair/1 client ' + channel), utf8('abu-pair/1 server ' + channel))
}

it.each([['different password', '9QXAP4TC', 'K7M2'], ['different channel', '9QXAP4TB', 'K7M3']])(
  'rejects both confirmations with a %s', (_, password, channel) => {
    const a = start('A')
    const b = start('B', password, channel)
    const left = native.spake2Finish(a.state, b.message)
    const right = native.spake2Finish(b.state, a.message)
    expect(timingSafeEqual(left.confirmation, right.expectedPeerConfirmation)).toBe(false)
    expect(timingSafeEqual(right.confirmation, left.expectedPeerConfirmation)).toBe(false)
  },
)

it('binds confirmations to roles and rejects state reuse, cross-session replay and altered registration', () => {
  const a = start('A')
  const b = start('B')
  const left = native.spake2Finish(a.state, b.message)
  const right = native.spake2Finish(b.state, a.message)
  expect(timingSafeEqual(left.confirmation, right.expectedPeerConfirmation)).toBe(true)
  expect(timingSafeEqual(right.confirmation, left.expectedPeerConfirmation)).toBe(true)
  expect(timingSafeEqual(left.confirmation, right.confirmation)).toBe(false)
  expect(() => native.spake2Finish(b.state, a.message)).toThrow()
  const plaintext = utf8('{"method":"pair.register"}')
  for (const direction of ['toClient', 'toServer'] as const) {
    const { nonce, ciphertext } = native.sealPairMessage(left.sealKey, direction, plaintext)
    const open = (key: Uint8Array, dir = direction) => native.openPairMessage(key, dir, nonce, ciphertext)
    expect(Buffer.from(open(right.sealKey))).toEqual(plaintext)
    expect(() => open(right.sealKey, direction === 'toClient' ? 'toServer' : 'toClient')).toThrow('PairSealError')
    const fresh = native.spake2Finish(start('B').state, a.message)
    expect(() => open(fresh.sealKey)).toThrow('PairSealError')
    ciphertext[0] ^= 1
    expect(() => open(right.sealKey)).toThrow('PairSealError')
  }
})
