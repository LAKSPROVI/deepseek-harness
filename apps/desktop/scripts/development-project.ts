/** Prepare the disposable npm-project view used by an unpackaged Electron shell. */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createDevelopmentProjectMetadata } from '../src/project-manager.ts'
import type { DesktopRelease } from '../src/release.ts'
import { DESKTOP_RUNTIME_FILE, type DesktopRuntimeDescriptor } from '../src/runtime-tree.ts'
import type { DesktopAutoUpdateTarget } from './desktop-auto-update-environment.mjs'
import { desktopTargetPlatform } from './desktop-build-paths.mjs'

interface PackageManifest {
  readonly name?: string
  readonly version?: string
  readonly dependencies?: Readonly<Record<string, string>>
}

/** Inputs whose locations differ between the launcher and isolated tests. */
export interface DevelopmentProjectOptions {
  /** Directory replaced with the generated development project. */
  readonly projectDir: string
  /** Current workspace's `apps/cli` package directory. */
  readonly cliDir: string
  /** Current workspace's private Desktop Host application directory. */
  readonly hostDir: string
  /** pnpm's workspace-wide virtual-hoist directory. */
  readonly dependencyDir: string
  /** Release identity written into the disposable project metadata. */
  readonly release: DesktopRelease
  /** Build target whose prepared payload the disposable project runs against. */
  readonly target: DesktopAutoUpdateTarget
}

function readManifest(path: string): PackageManifest {
  return JSON.parse(readFileSync(path, 'utf8')) as PackageManifest
}

function removeOwnedPath(path: string): void {
  let stat: ReturnType<typeof lstatSync>
  try {
    stat = lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (stat.isSymbolicLink()) {
    unlinkSync(path)
    return
  }
  if (stat.isDirectory()) {
    rmSync(path, { recursive: true })
    return
  }
  unlinkSync(path)
}

function dependencyLinks(sourceRoot: string): Map<string, string> {
  const links = new Map<string, string>()
  for (const entry of readdirSync(sourceRoot, { withFileTypes: true })) {
    if (entry.name === '.bin' || (!entry.isDirectory() && !entry.isSymbolicLink())) continue
    const source = join(sourceRoot, entry.name)
    if (entry.name.startsWith('@')) {
      for (const scoped of readdirSync(source, { withFileTypes: true })) {
        if (scoped.isDirectory() || scoped.isSymbolicLink()) {
          links.set(`${entry.name}/${scoped.name}`, join(source, scoped.name))
        }
      }
    } else {
      links.set(entry.name, source)
    }
  }
  return links
}

function collectWorkspaceDependencies(roots: readonly string[], links: Map<string, string>): void {
  const visited = new Set<string>()
  const visit = (directory: string): void => {
    const source = realpathSync(directory)
    if (visited.has(source)) return
    visited.add(source)
    const manifest = readManifest(join(source, 'package.json'))
    for (const [name, specifier] of Object.entries(manifest.dependencies ?? {})) {
      if (!specifier.startsWith('workspace:')) continue
      const dependency = join(source, 'node_modules', ...name.split('/'))
      if (!existsSync(dependency)) {
        throw new Error(`desktop development: ${name} is missing from ${source}; run pnpm install`)
      }
      links.set(name, dependency)
      visit(dependency)
    }
  }
  for (const directory of roots) visit(directory)
}

function canReuseProject(projectDir: string, links: ReadonlyMap<string, string>, descriptor: string): boolean {
  try {
    if (!lstatSync(projectDir).isDirectory()) return false
    if (!['package.json', 'pnpm-workspace.yaml', DESKTOP_RUNTIME_FILE]
      .every(file => lstatSync(join(projectDir, file)).isFile())) return false
    if (readFileSync(join(projectDir, DESKTOP_RUNTIME_FILE), 'utf8') !== descriptor) return false
    const modules = join(projectDir, 'node_modules')
    if (!lstatSync(modules).isDirectory()) return false
    for (const item of readdirSync(modules, { withFileTypes: true })) {
      if (item.name.startsWith('@') ? !item.isDirectory() : !item.isSymbolicLink()) return false
    }
    const existing = dependencyLinks(modules)
    if (existing.size !== links.size) return false
    for (const [name, target] of links) {
      const link = existing.get(name)
      if (link === undefined || !lstatSync(link).isSymbolicLink()) return false
      if (resolve(dirname(link), readlinkSync(link)) !== resolve(target)) return false
    }
    return true
  } catch (error) {
    if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return false
    throw error
  }
}

/**
 * Reuse a matching disposable project or recreate its projection of the built workspace.
 * @param options - Project destination, CLI package, release identity, and build target.
 * @returns the absolute project directory supplied by the caller.
 */
export function prepareDevelopmentProject(options: DevelopmentProjectOptions): string {
  const cliManifest = readManifest(join(options.cliDir, 'package.json'))
  if (cliManifest.name !== '@deepseek-ai/dsh' || cliManifest.version !== options.release.version) {
    throw new Error(
      `desktop development: apps/cli must be @deepseek-ai/dsh@${options.release.version}, found `
      + `${String(cliManifest.name)}@${String(cliManifest.version)}`,
    )
  }
  if (!existsSync(options.dependencyDir)) {
    throw new Error('desktop development: workspace dependency links are missing; run pnpm install')
  }
  const hostManifest = readManifest(join(options.hostDir, 'package.json'))
  if (hostManifest.name !== '@deepseek-ai/dsh-desktop-host' || hostManifest.version !== options.release.version) {
    throw new Error(
      `desktop development: apps/desktop-host must be @deepseek-ai/dsh-desktop-host@${options.release.version}, found `
      + `${String(hostManifest.name)}@${String(hostManifest.version)}`,
    )
  }
  if (!existsSync(join(options.hostDir, 'lib', 'index.js'))) {
    throw new Error('desktop development: apps/desktop-host/lib/index.js is missing; run pnpm run build')
  }

  const links = dependencyLinks(options.dependencyDir)
  collectWorkspaceDependencies([options.cliDir, options.hostDir], links)
  links.set('@deepseek-ai/dsh', options.cliDir)
  links.set('@deepseek-ai/dsh-desktop-host', options.hostDir)
  const sharedPackages: DesktopRuntimeDescriptor['sharedPackages'][number][] = []
  for (const [name, source] of links) {
    const target = realpathSync(source)
    links.set(name, target)
    const { version } = readManifest(join(target, 'package.json'))
    if (typeof version === 'string') sharedPackages.push({ name, version, path: `node_modules/${name}` })
  }
  const runtime: DesktopRuntimeDescriptor = { schemaVersion: 1, release: options.release,
    ...desktopTargetPlatform(options.target), sharedPackages, files: [] }
  const descriptor = `${JSON.stringify(runtime, undefined, 2)}\n`
  if (!canReuseProject(options.projectDir, links, descriptor)) {
    removeOwnedPath(options.projectDir)
    const destinationModules = join(options.projectDir, 'node_modules')
    mkdirSync(destinationModules, { recursive: true })
    for (const [name, target] of links) {
      const destination = join(destinationModules, name)
      mkdirSync(dirname(destination), { recursive: true })
      symlinkSync(target, destination, process.platform === 'win32' ? 'junction' : 'dir')
    }
    writeFileSync(join(options.projectDir, DESKTOP_RUNTIME_FILE), descriptor)
  }
  createDevelopmentProjectMetadata(options.projectDir, options.release)
  return options.projectDir
}
