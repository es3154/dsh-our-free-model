/**
 * Assemble vendor/channel-pack/pack.js = banner + esbuild body.
 * Mirrors scripts/build-channel-pack.mjs (banner quoting is unreliable through
 * the .cmd shim, so do the concatenation here).
 */
import { readFileSync, writeFileSync, rmSync } from 'node:fs'

const banner = readFileSync('D:/dhs/ofm/.banner.tmp.js', 'utf8')
const body = readFileSync('D:/dhs/ofm/vendor/channel-pack/.pack.body.tmp.js', 'utf8')
writeFileSync('D:/dhs/ofm/vendor/channel-pack/pack.js', banner + body)
rmSync('D:/dhs/ofm/vendor/channel-pack/.pack.body.tmp.js')
rmSync('D:/dhs/ofm/.banner.tmp.js')
console.log('assembled pack.js, banner lines:', banner.split('\n').length)
