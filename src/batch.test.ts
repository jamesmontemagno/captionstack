import { beforeEach, describe, expect, it, vi } from 'vitest'

const hookState = vi.hoisted(() => ({
  items: undefined as unknown,
  ref: undefined as { current: unknown } | undefined,
  writes: 0,
}))

const asyncFunctions = vi.hoisted(() => ({
  load: vi.fn(),
  analyze: vi.fn(),
}))

vi.mock('react', () => ({
  useCallback: (callback: unknown) => callback,
  useRef: (initial: unknown) => {
    hookState.ref ??= { current: initial }
    return hookState.ref
  },
  useState: (initial: unknown) => {
    hookState.items ??= initial
    return [
      hookState.items,
      (next: unknown) => {
        hookState.writes += 1
        hookState.items = typeof next === 'function'
          ? (next as (value: unknown) => unknown)(hookState.items)
          : next
      },
    ]
  },
}))

vi.mock('./converter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./converter')>()
  asyncFunctions.analyze.mockImplementation(actual.analyzeCuesAsync)
  return {
    ...actual,
    loadCaptionsAsync: asyncFunctions.load,
    analyzeCuesAsync: asyncFunctions.analyze,
  }
})

import {
  analyzeCues,
  analyzeCuesAsync,
  toEditableCues,
} from './converter'
import { buildBatchZip, useBatch, type BatchItem } from './batch'
import { loadCaptionsAsync as realLoadCaptionsAsync } from './converter/client'

function readU16(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8)
}

function readU32(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0
}

async function readZip(blob: Blob): Promise<Array<{ name: string; data: string }>> {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  const decoder = new TextDecoder()
  const count = readU16(bytes, bytes.length - 12)
  let offset = readU32(bytes, bytes.length - 6)
  const entries = []
  for (let index = 0; index < count; index += 1) {
    const size = readU32(bytes, offset + 24)
    const nameLength = readU16(bytes, offset + 28)
    const localOffset = readU32(bytes, offset + 42)
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength))
    const localNameLength = readU16(bytes, localOffset + 26)
    const dataStart = localOffset + 30 + localNameLength
    entries.push({ name, data: decoder.decode(bytes.subarray(dataStart, dataStart + size)) })
    offset += 46 + nameLength
  }
  return entries
}

function editableCues(text = 'Hello there.') {
  return toEditableCues([{ start: 1000, end: 3000, text }])
}

function readyItem(name: string, cues = editableCues(), sourceFormat: BatchItem['sourceFormat'] = 'srt'): BatchItem {
  return { id: name, name, size: 20, status: 'ready', sourceFormat, cues }
}

function currentItems(): BatchItem[] {
  return hookState.items as BatchItem[]
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

describe('batch quality analysis', () => {
  beforeEach(() => {
    hookState.items = undefined
    hookState.ref = undefined
    hookState.writes = 0
    asyncFunctions.load.mockReset()
    asyncFunctions.analyze.mockClear()
  })

  it('uses the async analyzer and retains blocking timing findings on the failed item', async () => {
    const cues = editableCues()
    cues[0] = { ...cues[0], end: 'not a time' }
    asyncFunctions.load.mockResolvedValue({ format: 'srt', cues })

    const batch = useBatch()
    batch.addFiles([new File(['ignored'], 'captions.srt')])
    await vi.waitFor(() => expect(currentItems()[0]?.status).toBe('error'))

    expect(asyncFunctions.analyze).toHaveBeenCalledWith(cues)
    expect(currentItems()[0].quality?.errorCount).toBeGreaterThan(0)
    expect(currentItems()[0].quality?.findings).toEqual(analyzeCues(cues).findings)
    expect(currentItems()[0].error).toContain('time')
  })

  it.each(['remove', 'clear'] as const)('does not analyze stale work after %s', async (operation) => {
    const pending = deferred<Awaited<ReturnType<typeof asyncFunctions.load>>>()
    asyncFunctions.load.mockReturnValue(pending.promise)

    const batch = useBatch()
    batch.addFiles([new File(['ignored'], 'captions.srt')])
    if (operation === 'remove') batch.removeItem(currentItems()[0].id)
    else batch.clear()

    pending.resolve({ format: 'srt', cues: editableCues() })
    await pending.promise
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(asyncFunctions.analyze).not.toHaveBeenCalled()
    expect(currentItems()).toEqual([])
  })

  it.each(['remove', 'clear'] as const)('does not update state when analysis resolves after %s', async (operation) => {
    const cues = editableCues()
    const pending = deferred<ReturnType<typeof analyzeCues>>()
    asyncFunctions.load.mockResolvedValue({ format: 'srt', cues })
    asyncFunctions.analyze.mockReturnValueOnce(pending.promise)

    const batch = useBatch()
    batch.addFiles([new File(['ignored'], 'captions.srt')])
    await vi.waitFor(() => expect(asyncFunctions.analyze).toHaveBeenCalledWith(cues))
    expect(currentItems()[0].status).toBe('reading')

    if (operation === 'remove') batch.removeItem(currentItems()[0].id)
    else batch.clear()
    const writesAfterRemoval = hookState.writes
    pending.resolve(analyzeCues(cues))
    await pending.promise
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(hookState.writes).toBe(writesAfterRemoval)
    expect(currentItems()).toEqual([])
  })

  it('loads mixed real formats and isolates a malformed file', async () => {
    asyncFunctions.load.mockImplementation(realLoadCaptionsAsync)
    const batch = useBatch()
    batch.addFiles([
      new File(['1\n00:00:01,000 --> 00:00:03,000\nHello from SRT.'], 'first.srt'),
      new File(['{not json'], 'broken.json'),
      new File(['WEBVTT\n\n00:00:04.000 --> 00:00:06.000\nHello from VTT.'], 'second.vtt'),
    ])
    await vi.waitFor(() => expect(currentItems().every((item) => item.status !== 'reading')).toBe(true))

    const [first, broken, second] = currentItems()
    expect(first).toMatchObject({ status: 'ready', sourceFormat: 'srt', cues: [{ text: 'Hello from SRT.' }] })
    expect(second).toMatchObject({ status: 'ready', sourceFormat: 'vtt', cues: [{ text: 'Hello from VTT.' }] })
    expect(broken).toMatchObject({ status: 'error', error: expect.stringContaining('not valid JSON') })
    expect(first.quality).toEqual(analyzeCues(first.cues!))
    expect(second.quality).toEqual(analyzeCues(second.cues!))
    expect(asyncFunctions.analyze).toHaveBeenCalledTimes(2)

    const result = await buildBatchZip(currentItems(), 'vtt', true)
    const entries = await readZip(result.blob)
    expect(entries.map((entry) => entry.name)).toEqual(['first.vtt', 'second.vtt', 'quality-report.csv'])
    expect(entries[0].data).toContain('Hello from SRT.')
    expect(entries[1].data).toContain('Hello from VTT.')
    expect(entries[2].data).toContain('"broken.json","","","error"')
    expect(result.failures).toEqual([])
  })

  it('matches the synchronous analyzer report for the same cues', async () => {
    const cues = editableCues('A cue with   extra spaces.')
    await expect(analyzeCuesAsync(cues)).resolves.toEqual(analyzeCues(cues))
  })
})

describe('buildBatchZip', () => {
  it('converts mixed source formats to the selected output format', async () => {
    const vtt = readyItem('one.srt', editableCues(), 'srt')
    const srt = readyItem('two.vtt', editableCues('A second caption.'), 'vtt')
    const result = await buildBatchZip([vtt, srt], 'vtt')
    const entries = await readZip(result.blob)

    expect(entries.map((entry) => entry.name)).toEqual(['one.vtt', 'two.vtt'])
    expect(entries[0].data).toContain('WEBVTT')
    expect(entries[1].data).toContain('A second caption.')
    expect(result.failures).toEqual([])
  })

  it('includes unique archive names and maps each duplicate to its quality-report row', async () => {
    const first = readyItem('same.srt')
    const second = readyItem('same.srt', editableCues('A second caption.'), 'vtt')
    first.quality = analyzeCues(first.cues!)
    second.quality = analyzeCues(second.cues!)
    const result = await buildBatchZip([first, second], 'srt', true)
    const entries = await readZip(result.blob)

    expect(entries.map((entry) => entry.name)).toEqual(['same.srt', 'same (1).srt', 'quality-report.csv'])
    expect(entries[2].data).toContain('"same.srt","same.srt","srt","ready"')
    expect(entries[2].data).toContain('"same.srt","same (1).srt","vtt","ready"')
  })

  it('keeps good files when serialization fails and reports the failed file by default', async () => {
    const bad = readyItem('bad.srt')
    bad.cues![0] = { ...bad.cues![0], end: 'invalid' }
    const good = readyItem('good.srt')
    const result = await buildBatchZip([bad, good], 'vtt')
    const entries = await readZip(result.blob)

    expect(entries.map((entry) => entry.name)).toEqual(['good.vtt'])
    expect(entries[0].data).toContain('Hello there.')
    expect(result.failures).toEqual([{ filename: 'bad.srt', error: expect.stringContaining('time') }])

    const withReport = await buildBatchZip([bad, good], 'vtt', true)
    const reportEntry = (await readZip(withReport.blob)).find((entry) => entry.name === 'quality-report.csv')
    expect(reportEntry?.data).toContain('"bad.srt","","srt","error"')
    expect(reportEntry?.data).toContain('Enter a valid time')
  })

  it('does not count files that were already failed before export as export failures', async () => {
    const failed: BatchItem = {
      id: 'read-error',
      name: 'read-error.srt',
      size: 20,
      status: 'error',
      error: 'Could not parse this file.',
    }
    const result = await buildBatchZip([failed, readyItem('good.srt')], 'vtt')
    const entries = await readZip(result.blob)

    expect(entries.map((entry) => entry.name)).toEqual(['good.vtt'])
    expect(result.failures).toEqual([])
  })

  it('escapes CSV fields and neutralizes spreadsheet formulas', async () => {
    const item = readyItem('=SUM(1,2)"quoted".srt')
    item.quality = analyzeCues(item.cues!)
    const result = await buildBatchZip([item], 'srt', true)
    const entries = await readZip(result.blob)
    const report = entries.find((entry) => entry.name === 'quality-report.csv')!.data

    expect(report).toContain(`"'=SUM(1,2)""quoted"".srt"`)
    expect(report).toContain(`"'=SUM(1,2)-quoted-.srt"`)
  })

  it('neutralizes leading tabs, carriage returns, and newlines in report fields', async () => {
    const items = ['\tname.srt', '\rname.srt', '\nname.srt'].map((name) => {
      const item = readyItem(name)
      item.quality = analyzeCues(item.cues!)
      return item
    })
    const result = await buildBatchZip(items, 'srt', true)
    const entries = await readZip(result.blob)
    const report = entries.find((entry) => entry.name === 'quality-report.csv')!.data

    expect(report).toContain(`"'\tname.srt"`)
    expect(report).toContain(`"'\rname.srt"`)
    expect(report).toContain(`"'\nname.srt"`)
  })

  it('blocks invalid timing at export for ready items without a stored quality report', async () => {
    const invalid = readyItem('invalid.srt')
    invalid.cues![0] = { ...invalid.cues![0], end: 'invalid' }
    const valid = readyItem('valid.srt')
    const result = await buildBatchZip([invalid, valid], 'vtt')
    const entries = await readZip(result.blob)

    expect(entries.map((entry) => entry.name)).toEqual(['valid.vtt'])
    expect(result.failures).toEqual([{ filename: 'invalid.srt', error: expect.stringContaining('time') }])
    expect(asyncFunctions.analyze).toHaveBeenCalledWith(invalid.cues)
  })
})
