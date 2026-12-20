import { useMemo, useState } from 'react'
import type { BatchItem } from './batch'

const FINDINGS_PAGE_SIZE = 8

interface BatchPanelProps {
  items: BatchItem[]
  isDragging: boolean
  onAddMore: () => void
  onRemove: (id: string) => void
  onClear: () => void
  onDragEnter: () => void
  onDragLeave: () => void
  onDrop: (files: File[]) => void
}

function readableBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function StatusIcon({ status }: { status: BatchItem['status'] }) {
  return (
    <svg className={`batch-status-icon is-${status}`} width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {status === 'reading' && <path d="M12 3a9 9 0 1 0 9 9" />}
      {status === 'ready' && <path d="M5 12.5l4 4L19 6.5" />}
      {status === 'error' && <><circle cx="12" cy="12" r="9" /><path d="M12 7.5v5M12 16v.3" /></>}
    </svg>
  )
}

function checkLabel(check: string): string {
  return check
    .split('-')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
}

function BatchPanel({ items, isDragging, onAddMore, onRemove, onClear, onDragEnter, onDragLeave, onDrop }: BatchPanelProps) {
  const [findingsPage, setFindingsPage] = useState(0)
  const qualitySummaries = useMemo(
    () => items.map((item) => ({ item, report: item.quality, findingCount: item.quality?.findings.length ?? 0 })),
    [items],
  )
  const qualityTotals = useMemo(() => {
    const totals = { analyzedFiles: 0, findingCount: 0, errorCount: 0, warningCount: 0, cueCount: 0, unreadableCount: 0 }
    for (const summary of qualitySummaries) {
      if (!summary.report) {
        if (summary.item.status === 'error') totals.unreadableCount += 1
        continue
      }
      totals.analyzedFiles += 1
      totals.findingCount += summary.findingCount
      totals.errorCount += summary.report.errorCount
      totals.warningCount += summary.report.warningCount
      totals.cueCount += summary.item.cues?.length ?? 0
    }
    return totals
  }, [qualitySummaries])
  const { analyzedFiles, findingCount, errorCount: qualityErrorCount, warningCount, cueCount: analyzedCueCount, unreadableCount } = qualityTotals
  const pageCount = Math.max(1, Math.ceil(findingCount / FINDINGS_PAGE_SIZE))
  const currentPage = Math.min(findingsPage, pageCount - 1)
  const firstFinding = currentPage * FINDINGS_PAGE_SIZE
  const visibleFindings = useMemo(() => {
    const pageFindings: Array<{ item: BatchItem; finding: NonNullable<BatchItem['quality']>['findings'][number] }> = []
    let skipped = firstFinding
    for (const summary of qualitySummaries) {
      if (!summary.report) continue
      if (skipped >= summary.findingCount) {
        skipped -= summary.findingCount
        continue
      }
      const available = FINDINGS_PAGE_SIZE - pageFindings.length
      pageFindings.push(...summary.report.findings.slice(skipped, skipped + available).map((finding) => ({ item: summary.item, finding })))
      skipped = 0
      if (pageFindings.length === FINDINGS_PAGE_SIZE) break
    }
    return pageFindings
  }, [firstFinding, qualitySummaries])

  return (
    <div
      className={`batch-panel${isDragging ? ' is-dragging' : ''}`}
      onDragEnter={(event) => { event.preventDefault(); onDragEnter() }}
      onDragOver={(event) => event.preventDefault()}
      onDragLeave={(event) => { event.preventDefault(); onDragLeave() }}
      onDrop={(event) => { event.preventDefault(); onDrop(Array.from(event.dataTransfer.files)) }}
    >
      <ul className="batch-list" aria-label="Files in this batch">
        {items.map((item) => (
          <li key={item.id} className={`batch-item is-${item.status}`}>
            <StatusIcon status={item.status} />
            <div className="batch-item-primary">
              <strong>{item.name}</strong>
              <span>
                {readableBytes(item.size)}
                {item.cues && ` · ${item.cues.length.toLocaleString()} cues`}
                {item.status === 'reading' && ' · Reading…'}
              </span>
              {item.quality && (
                <span className="batch-item-quality-counts" aria-label={`${item.quality.errorCount} errors, ${item.quality.warningCount} warnings`}>
                  {item.quality.errorCount} {item.quality.errorCount === 1 ? 'error' : 'errors'}
                  {' · '}
                  {item.quality.warningCount} {item.quality.warningCount === 1 ? 'warning' : 'warnings'}
                </span>
              )}
              {item.status === 'error' && item.error && !item.quality && <span className="batch-item-error" role="alert">{item.error}</span>}
              {item.status === 'error' && item.quality && <span className="batch-item-error">Needs attention before conversion</span>}
            </div>
            {item.sourceFormat && <span className="detected-format">{item.sourceFormat.toUpperCase()}</span>}
            <button type="button" className="icon-button batch-remove" aria-label={`Remove ${item.name} from the batch`} onClick={() => onRemove(item.id)}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
            </button>
          </li>
        ))}
      </ul>
      <div className="batch-actions">
        <button type="button" className="text-button" onClick={onAddMore}>+ Add more files</button>
        <span className="batch-hint">or drop them here</span>
        <button type="button" className="text-button batch-clear" onClick={onClear}>Clear all</button>
      </div>
      {(analyzedFiles > 0 || unreadableCount > 0) && (
        <section className="batch-quality" aria-label="Batch quality review">
          <div className="batch-quality-summary">
            <div>
              <h3>Quality review</h3>
              <p>
                {analyzedFiles.toLocaleString()} {analyzedFiles === 1 ? 'file' : 'files'} analyzed
                {' · '}{analyzedCueCount.toLocaleString()} {analyzedCueCount === 1 ? 'cue' : 'cues'}
                {' · '}{qualityErrorCount.toLocaleString()} {qualityErrorCount === 1 ? 'error' : 'errors'}
                {' · '}{warningCount.toLocaleString()} {warningCount === 1 ? 'warning' : 'warnings'}
                {unreadableCount > 0 && ` · ${unreadableCount} ${unreadableCount === 1 ? 'file' : 'files'} couldn’t be analyzed`}
              </p>
            </div>
            <span className="batch-quality-privacy">Reviewed on this device</span>
          </div>
          {findingCount === 0 ? (
            <p className="batch-quality-empty">
              {analyzedFiles > 0 ? 'No quality findings in the analyzed files.' : 'No files have finished analysis yet.'}
            </p>
          ) : (
            <div className="batch-findings">
              <div className="batch-findings-heading">
                <h4>All findings <span>({findingCount.toLocaleString()})</span></h4>
                {pageCount > 1 && (
                  <nav className="batch-findings-pagination" aria-label="Quality findings pages">
                    <button type="button" className="text-button" disabled={currentPage === 0} onClick={() => setFindingsPage(currentPage - 1)}>Previous</button>
                    <span aria-live="polite">
                      {firstFinding + 1}–{Math.min(firstFinding + FINDINGS_PAGE_SIZE, findingCount)} of {findingCount}
                    </span>
                    <button type="button" className="text-button" disabled={currentPage >= pageCount - 1} onClick={() => setFindingsPage(currentPage + 1)}>Next</button>
                  </nav>
                )}
              </div>
              <ol className="batch-finding-list" start={firstFinding + 1}>
                {visibleFindings.map(({ item, finding }) => {
                  const cue = item.cues?.[finding.cueIndex]
                  return (
                    <li key={`${item.id}-${finding.id}`} className={`batch-finding is-${finding.severity}`}>
                      <div className="batch-finding-heading">
                        <span className={`batch-finding-severity is-${finding.severity}`}>{finding.severity}</span>
                        <strong>{checkLabel(finding.check)}</strong>
                        <span className="batch-finding-location">{item.name} · Cue {finding.cueIndex + 1}</span>
                      </div>
                      <p className="batch-finding-message">{finding.message}</p>
                      {cue && (
                        <div className="batch-finding-cue">
                          <span className="batch-finding-time">{cue.start} → {cue.end}</span>
                          <p>{cue.text || '(empty caption)'}</p>
                        </div>
                      )}
                    </li>
                  )
                })}
              </ol>
              {pageCount > 1 && (
                <nav className="batch-findings-pagination batch-findings-pagination-bottom" aria-label="Quality findings pages">
                  <button type="button" className="text-button" disabled={currentPage === 0} onClick={() => setFindingsPage(currentPage - 1)}>Previous</button>
                  <span aria-live="polite">
                    Page {currentPage + 1} of {pageCount}
                  </span>
                  <button type="button" className="text-button" disabled={currentPage >= pageCount - 1} onClick={() => setFindingsPage(currentPage + 1)}>Next</button>
                </nav>
              )}
            </div>
          )}
        </section>
      )}
    </div>
  )
}

export default BatchPanel
