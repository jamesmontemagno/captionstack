import { useCallback, useRef, useState } from 'react'
import {
  formats,
  analyzeCuesAsync,
  loadCaptionsAsync,
  serializeCaptionsAsync,
  type EditableCue,
  type FormatId,
  type QualityReport,
} from './converter'
import { createZip, uniqueZipNames } from './converter/zip'

export const MAX_FILE_SIZE = 10 * 1024 * 1024
const ACCEPTED = new Set(formats.map((format) => format.extension.slice(1)).concat('xml'))

export type BatchStatus = 'reading' | 'ready' | 'error'

export interface BatchItem {
  id: string
  name: string
  size: number
  status: BatchStatus
  sourceFormat?: FormatId
  cues?: EditableCue[]
  quality?: QualityReport
  error?: string
}

export function cleanBaseName(filename: string): string {
  return filename
    .replace(/\.[^.]+$/, '')
    .replace(/[<>:"/\\|?*]/g, '-')
    .split('')
    .map((character) => character.charCodeAt(0) < 32 ? '-' : character)
    .join('')
}

/** Returns a user-facing reason the file can't be converted, or null when it should be read. */
export function rejectReason(file: File): string | null {
  if (file.size > MAX_FILE_SIZE) return 'Larger than the 10 MB limit.'
  if (file.size === 0) return 'This file is empty.'
  const extension = file.name.includes('.') ? file.name.split('.').pop()!.toLowerCase() : ''
  if (extension && !ACCEPTED.has(extension)) return `.${extension} files aren’t a supported caption format.`
  return null
}

let nextId = 0

export function useBatch() {
  const [items, setItems] = useState<BatchItem[]>([])
  // Files are kept outside state; they are only needed while reading.
  const filesRef = useRef(new Map<string, File>())

  const update = useCallback((id: string, changes: Partial<BatchItem>) => {
    if (!filesRef.current.has(id)) return
    setItems((current) => current.map((item) => (item.id === id ? { ...item, ...changes } : item)))
  }, [])

  const addFiles = useCallback((files: File[]) => {
    const additions: BatchItem[] = files.map((file) => {
      const id = `batch-${(nextId += 1)}`
      const reason = rejectReason(file)
      if (!reason) filesRef.current.set(id, file)
      return reason
        ? { id, name: file.name, size: file.size, status: 'error', error: reason }
        : { id, name: file.name, size: file.size, status: 'reading' }
    })
    setItems((current) => [...current, ...additions])

    for (const item of additions) {
      const file = filesRef.current.get(item.id)
      if (!file) continue
      loadCaptionsAsync(file)
        .then(async (loaded) => {
          if (!filesRef.current.has(item.id)) return
          const quality = await analyzeCuesAsync(loaded.cues)
          if (!filesRef.current.has(item.id)) return
          const blockingFinding = quality.findings.find((finding) => finding.severity === 'error')
          update(item.id, {
            status: quality.errorCount > 0 ? 'error' : 'ready',
            sourceFormat: loaded.format,
            cues: loaded.cues,
            quality,
            ...(quality.errorCount > 0
              ? { error: blockingFinding?.message ?? 'This file has timing errors.' }
              : {}),
          })
        })
        .catch((caught: unknown) =>
          update(item.id, { status: 'error', error: caught instanceof Error ? caught.message : 'This file could not be read.' }),
        )
        .finally(() => filesRef.current.delete(item.id))
    }
  }, [update])

  const removeItem = useCallback((id: string) => {
    filesRef.current.delete(id)
    setItems((current) => current.filter((item) => item.id !== id))
  }, [])

  const clear = useCallback(() => {
    filesRef.current.clear()
    setItems([])
  }, [])

  const readyCount = items.filter((item) => item.status === 'ready').length
  const errorCount = items.filter((item) => item.status === 'error').length
  const isReading = items.some((item) => item.status === 'reading')

  return { items, addFiles, removeItem, clear, readyCount, errorCount, isReading }
}

export function zipFileName(format: FormatId, count: number): string {
  return `captionstack-${count}-files-${format}.zip`
}

function csvCell(value: string | number): string {
  const text = String(value)
  const startsWithControl = text.length > 0 && text.charCodeAt(0) <= 0x1f
  const startsWithFormula = /^[=+\-@]/u.test(text.trimStart())
  const safe = startsWithControl || startsWithFormula ? `'${text}` : text
  return `"${safe.replace(/"/g, '""')}"`
}

export interface BatchExportFailure {
  filename: string
  error: string
}

export interface BatchZipResult {
  blob: Blob
  failures: BatchExportFailure[]
}

function qualityReportCsv(
  items: BatchItem[],
  archiveNames: Map<number, string>,
  failures: Array<string | undefined>,
): string {
  const header = ['filename', 'archive_filename', 'source_format', 'status', 'error_count', 'warning_count', 'findings', 'failure']
  const rows = items.map((item, index) => {
    const failure = failures[index] ?? (item.status === 'error' ? item.error ?? 'This file could not be converted.' : '')
    const findings = item.quality?.findings
      .map((finding) => `${finding.severity}: ${finding.check} (cue ${finding.cueIndex + 1}) — ${finding.message}`)
      .join(' | ') ?? ''
    return [
      item.name,
      archiveNames.get(index) ?? '',
      item.sourceFormat ?? '',
      failure ? 'error' : item.status,
      item.quality?.errorCount ?? 0,
      item.quality?.warningCount ?? 0,
      findings,
      failure,
    ].map(csvCell).join(',')
  })
  return [header.map(csvCell).join(','), ...rows].join('\r\n') + '\r\n'
}

/** Serializes ready items independently, optionally including a per-file quality CSV report. */
export async function buildBatchZip(
  items: BatchItem[],
  format: FormatId,
  includeQualityReport = false,
): Promise<BatchZipResult> {
  const extension = formats.find((candidate) => candidate.id === format)?.extension ?? `.${format}`
  const failures: Array<string | undefined> = items.map(() => undefined)
  const successful: Array<{ index: number; name: string; data: string }> = []
  await Promise.all(items.map(async (item, index) => {
    if (item.status !== 'ready') return
    if (!item.cues) {
      failures[index] = 'No parsed captions are available.'
      return
    }
    try {
      const quality = item.quality ?? await analyzeCuesAsync(item.cues)
      if (quality.errorCount > 0) {
        failures[index] = quality.findings.find((finding) => finding.severity === 'error')?.message
          ?? 'This file has timing errors.'
        return
      }
      const serialized = await serializeCaptionsAsync(item.cues, format)
      successful.push({
        index,
        name: `${cleanBaseName(item.name) || 'captions'}${extension}`,
        data: serialized.output,
      })
    } catch (caught) {
      failures[index] = caught instanceof Error ? caught.message : 'This file could not be serialized.'
    }
  }))

  successful.sort((left, right) => left.index - right.index)
  const archiveEntryNames = uniqueZipNames([
    ...successful.map((entry) => entry.name),
    ...(includeQualityReport ? ['quality-report.csv'] : []),
  ])
  const archiveNames = new Map<number, string>()
  successful.forEach((entry, index) => archiveNames.set(entry.index, archiveEntryNames[index]))
  const entries = successful.map((entry, index) => ({ name: archiveEntryNames[index], data: entry.data }))
  if (includeQualityReport) {
    entries.push({
      name: archiveEntryNames[archiveEntryNames.length - 1],
      data: qualityReportCsv(items, archiveNames, failures),
    })
  }
  return {
    blob: new Blob([createZip(entries)], { type: 'application/zip' }),
    failures: items.flatMap((item, index) => failures[index]
      ? [{ filename: item.name, error: failures[index]! }]
      : []),
  }
}
