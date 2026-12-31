import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const rootDir = path.resolve(import.meta.dirname, '..')
const sharpPkgPath = path.join(rootDir, 'node_modules', 'sharp', 'package.json')
if (!fs.existsSync(sharpPkgPath)) {
  console.log('[prepare-win-native] sharp not installed, skipping.')
  process.exit(0)
}

const sharpPkg = JSON.parse(fs.readFileSync(sharpPkgPath, 'utf-8'))
const winPkgName = '@img/sharp-win32-x64'
const winPkgVersion =
  sharpPkg.optionalDependencies?.[winPkgName] || sharpPkg.version
const targetDir = path.join(rootDir, 'node_modules', '@img', 'sharp-win32-x64')
const targetPkgJson = path.join(targetDir, 'package.json')

if (fs.existsSync(targetPkgJson)) {
  try {
    const installed = JSON.parse(fs.readFileSync(targetPkgJson, 'utf-8'))
    if (installed.version === winPkgVersion) {
      console.log(
        `[prepare-win-native] ${winPkgName}@${winPkgVersion} already present.`
      )
      process.exit(0)
    }
  } catch {
    // re-fetch below
  }
}

console.log(
  `[prepare-win-native] Fetching ${winPkgName}@${winPkgVersion} for Windows x64 cross-packaging…`
)
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wirecut-win-sharp-'))
try {
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const tgzName = execFileSync(
    npmBin,
    ['pack', `${winPkgName}@${winPkgVersion}`, '--pack-destination', tmpDir],
    { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'inherit'] }
  )
    .trim()
    .split(/\r?\n/)
    .pop()

  if (!tgzName) {
    throw new Error(`npm pack did not produce a tarball for ${winPkgName}`)
  }

  const tgzPath = path.join(tmpDir, tgzName)
  fs.rmSync(targetDir, { recursive: true, force: true })
  fs.mkdirSync(targetDir, { recursive: true })

  execFileSync('tar', ['-xzf', tgzPath, '-C', targetDir, '--strip-components=1'], {
    stdio: 'inherit',
  })

  if (!fs.existsSync(targetPkgJson)) {
    throw new Error(`Failed to extract ${winPkgName} into ${targetDir}`)
  }
  console.log(
    `[prepare-win-native] Installed ${winPkgName}@${winPkgVersion} into node_modules/@img/sharp-win32-x64`
  )
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true })
}
