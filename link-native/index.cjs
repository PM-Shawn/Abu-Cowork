'use strict'

const { platform, arch } = process
const abi = platform === 'linux' ? '-gnu' : ''
module.exports = require(`./abu-link-native.${platform}-${arch}${abi}.node`)
