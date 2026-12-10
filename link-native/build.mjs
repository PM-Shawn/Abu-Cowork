import { execFileSync } from 'node:child_process'
import { copyFileSync } from 'node:fs'
import { join } from 'node:path'

const cwd = import.meta.dirname
const options = { cwd, encoding: 'utf8' }
const { target_directory: target } = JSON.parse(execFileSync('cargo', ['metadata', '--no-deps', '--format-version', '1'], options))
const debug = process.argv.includes('--debug')
execFileSync('cargo', ['build', '--locked', ...(debug ? [] : ['--release'])], { cwd, stdio: 'inherit' })

const libraries = { darwin: 'libabu_link_native.dylib', win32: 'abu_link_native.dll', linux: 'libabu_link_native.so' }
const abi = process.platform === 'linux' ? '-gnu' : ''
const binary = `abu-link-native.${process.platform}-${process.arch}${abi}.node`
copyFileSync(join(target, debug ? 'debug' : 'release', libraries[process.platform]), join(cwd, binary))
