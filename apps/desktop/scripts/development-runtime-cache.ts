/** Verify reusable development resources and replace them only after successful preparation. */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'

const RECEIPT = '.dsh-development-runtime.json'

/**
 * Hash resource names and contents, rejecting special filesystem entries.
 * @param root - Resource directory.
 * @returns SHA-256 resource identity.
 */
export function runtimeFingerprint(root: string): string {
  const hash = createHash('sha256')
  function visit(directory: string, relative: string): void {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (relative === '' && entry.name === RECEIPT) continue
      const name = `${relative}/${entry.name}`
      hash.update(JSON.stringify(name))
      if (entry.isDirectory()) visit(join(directory, entry.name), name)
      else if (entry.isFile()) hash.update(createHash('sha256').update(readFileSync(join(directory, entry.name))).digest())
      else throw new Error(`development runtime: unsupported resource ${name}`)
    }
  }
  visit(root, '')
  return hash.digest('hex')
}

/** Inputs for an exclusive, verified development resource preparation. */
export interface CachedRuntimeOptions {
  readonly output: string
  readonly key: string
  readonly prepare: (directory: string) => Promise<void>
  readonly verify: (directory: string) => void
}

/**
 * Publish an immutable verified generation without replacing resources used by another process.
 * @param options - Input identity, preparation and verification callbacks.
 * @returns Reused or prepared resource directory. Incomplete generations are never referenced by the atomic pointer.
 */
export async function prepareCachedRuntime(options: CachedRuntimeOptions): Promise<{ kind: 'reused' | 'prepared'; directory: string }> {
  const root = `${options.output}.generations`
  mkdirSync(root, { recursive: true })
  const pointer = join(root, 'current.json')
  if (existsSync(pointer)) {
    let receipt: unknown
    try { receipt = JSON.parse(readFileSync(pointer, 'utf8')) } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
    }
    if (typeof receipt === 'object' && receipt !== null && 'key' in receipt && receipt.key === options.key
      && 'generation' in receipt && typeof receipt.generation === 'string'
      && /^[a-f0-9-]{36}$/u.test(receipt.generation) && 'digest' in receipt) {
      const directory = join(root, receipt.generation)
      if (existsSync(directory) && receipt.digest === runtimeFingerprint(directory)) return { kind: 'reused', directory }
    }
  }
  const staging = mkdtempSync(join(root, '.preparing-'))
  const generation = randomUUID()
  const directory = join(root, generation)
  try {
    await options.prepare(staging)
    options.verify(staging)
    const digest = runtimeFingerprint(staging)
    renameSync(staging, directory)
    await writeFileAtomic(pointer, JSON.stringify({ key: options.key, generation, digest }), { mode: 0o600 })
    return { kind: 'prepared', directory }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}
