const { execFileSync } = require('node:child_process')
const { timingSafeEqual } = require('node:crypto')
const { join } = require('node:path')
const assert = require('node:assert/strict')
const { test } = require('node:test')
const { spake2Start, spake2Finish, openPairMessage } = require('@abu/link-native')

for (const role of ['A', 'B']) {
  test(`validates both confirmations and decrypts python-spake2 role ${role}'s registration`, () => {
    const local = spake2Start(role === 'A' ? 'B' : 'A', Buffer.from('9QXAP4TB'),
      Buffer.from('abu-pair/1 client K7M2'), Buffer.from('abu-pair/1 server K7M2'))
    const python = process.env.INTEROP_PYTHON
    assert.ok(python, 'Set INTEROP_PYTHON to the test virtual environment interpreter')
    const peer = JSON.parse(execFileSync(python, [join(__dirname, 'interop.py')], {
      input: JSON.stringify({ role, message: Buffer.from(local.message).toString('hex') }),
      encoding: 'utf8',
    }))
    const bytes = field => Buffer.from(peer[field], 'hex')
    const keys = spake2Finish(local.state, bytes('message'))
    assert.ok(timingSafeEqual(keys.confirmation, bytes('expected')))
    assert.ok(timingSafeEqual(keys.expectedPeerConfirmation, bytes('confirmation')))
    const plaintext = openPairMessage(keys.sealKey, peer.direction, bytes('nonce'), bytes('ciphertext'))
    assert.equal(Buffer.from(plaintext).toString(), 'pair.register')
  })
}
