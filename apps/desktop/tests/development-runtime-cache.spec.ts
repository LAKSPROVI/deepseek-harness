import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prepareCachedRuntime } from '../scripts/development-runtime-cache.ts'
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-runtime-cache-')); roots.push(root)
  const output = join(root, 'runtime')
  return { output, key: 'one', prepare: async (path: string) => { writeFileSync(join(path, 'python'), 'valid') },
    verify: (path: string) => { expect(readFileSync(join(path, 'python'), 'utf8')).toBe('valid') } }
}
it('reuses verified bytes and rebuilds corrupted or changed inputs', async () => {
  const options = fixture()
  const first = await prepareCachedRuntime(options)
  expect(first.kind).toBe('prepared')
  expect(await prepareCachedRuntime(options)).toEqual({ ...first, kind: 'reused' })
  writeFileSync(join(first.directory, 'python'), 'bad')
  const second = await prepareCachedRuntime(options)
  expect(second.directory).not.toBe(first.directory)
  expect((await prepareCachedRuntime({ ...options, key: 'two' })).kind).toBe('prepared')
})
it('keeps the previously published runtime after failed preparation or verification', async () => {
  const options = fixture(); const previous = await prepareCachedRuntime(options)
  await expect(prepareCachedRuntime({ ...options, key: 'two', prepare: async () => { throw new Error('failed') } })).rejects.toThrow('failed')
  await expect(prepareCachedRuntime({ ...options, key: 'two', verify: () => { throw new Error('invalid') } })).rejects.toThrow('invalid')
  expect(await prepareCachedRuntime(options)).toEqual({ ...previous, kind: 'reused' })
})
it('ignores interrupted preparations and permits independent concurrent preparations', async () => {
  const options = fixture()
  mkdirSync(`${options.output}.generations/.preparing-interrupted`, { recursive: true })
  const results = await Promise.all([prepareCachedRuntime(options), prepareCachedRuntime(options)])
  for (const result of results) expect(readFileSync(join(result.directory, 'python'), 'utf8')).toBe('valid')
  expect((await prepareCachedRuntime(options)).kind).toBe('reused')
})
