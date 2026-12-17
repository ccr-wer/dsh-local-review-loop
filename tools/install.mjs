/**
 * Safe install: edits the profile package.json with Node (never PowerShell
 * Set-Content, which writes a UTF-8 BOM that DSH rejects at startup), links the
 * package directory, then re-parses the file to prove it is still valid JSON.
 *
 *   node tools/install.mjs
 */
import fs from 'node:fs'
import path from 'node:path'

const PROFILE = path.join(process.env.USERPROFILE ?? '', '.dsh', 'profiles', 'desktop')
const PKG = path.join(PROFILE, 'package.json')
// `import.meta.url` is percent-encoded and carries a leading slash on Windows.
const here = path.dirname(decodeURIComponent(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/u, '$1')))
const SRC = path.resolve(here, '..')
const NAME = '@ccr-wer/dsh-local-review-loop'

const raw = fs.readFileSync(PKG, 'utf8')
if (raw.charCodeAt(0) === 0xFEFF) throw new Error('profile package.json 已带 BOM，先修复再装')
const pkg = JSON.parse(raw)

pkg.dependencies = pkg.dependencies ?? {}
pkg.dependencies[NAME] = `link:${SRC.replaceAll('\\', '/')}`

const bundles = Array.isArray(pkg.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : []
if (!bundles.includes(NAME)) bundles.push(NAME)
pkg.dsh = pkg.dsh ?? {}
pkg.dsh.profile = pkg.dsh.profile ?? {}
pkg.dsh.profile.bundles = bundles

fs.writeFileSync(PKG, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')

// prove the write is clean before anyone restarts
const verifyRaw = fs.readFileSync(PKG, 'utf8')
if (verifyRaw.charCodeAt(0) === 0xFEFF) throw new Error('写回后出现 BOM')
JSON.parse(verifyRaw)

const link = path.join(PROFILE, 'node_modules', NAME)
if (fs.existsSync(link)) {
  const target = fs.realpathSync(link)
  if (path.resolve(target) !== path.resolve(SRC)) {
    throw new Error(`已存在指向其它位置的链接：${target}`)
  }
} else {
  fs.symlinkSync(SRC, link, 'junction')
}

console.log(`dependency  ${pkg.dependencies[NAME]}`)
console.log(`bundles     ${bundles.length} 项，含插件 = ${bundles.includes(NAME)}`)
console.log(`junction    ${link} -> ${SRC}`)
console.log('写入自检    JSON 有效、无 BOM')
