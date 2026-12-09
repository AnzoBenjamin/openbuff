import { useEffect, useRef, useState } from 'react'

import type { WorkboardPins } from '../workspace/workboard-pins'
import type { WorkspaceReviewNote, WorkspaceReviewPort } from '../workspace/workspace-review'

/** Only the visible, already admitted Workboard reads private notes and pins. */
export function useWorkboardRecords(enabled: boolean, scope: string, review?: Pick<WorkspaceReviewPort, 'list'>, pins?: WorkboardPins) {
  const [version, setVersion] = useState(0)
  const pinSequence = useRef(0)
  const [noteCapture, setNotes] = useState<{ scope: string; items?: readonly WorkspaceReviewNote[]; notice?: string }>()
  const [pinCapture, setPins] = useState<{ scope: string; keys: readonly string[]; notice?: string }>()
  useEffect(() => {
    if (!enabled) return
    let active = true
    if (review) void review.list().then(items => { if (active) setNotes({ scope, items }) }, () => {
      if (active) setNotes({ scope, notice: 'Local review notes unavailable' })
    })
    const sequence = pinSequence.current
    if (pins) void pins.list().then(keys => { if (active && pinSequence.current === sequence) setPins({ scope, keys }) }, () => {
      if (active && pinSequence.current === sequence) setPins(old => ({ scope, keys: old?.scope === scope ? old.keys : [], notice: 'Local pins unavailable' }))
    })
    return () => { active = false }
  }, [enabled, scope, review, pins, version])
  return {
    notes: noteCapture?.scope === scope ? noteCapture.items : undefined,
    pins: pinCapture?.scope === scope ? pinCapture.keys : [],
    notices: [noteCapture?.scope === scope ? noteCapture.notice : undefined, pinCapture?.scope === scope ? pinCapture.notice : undefined],
    refresh: () => setVersion(old => old + 1),
    toggle: pins && (async (key: string) => {
      const sequence = ++pinSequence.current
      const keys = await pins.toggle(key)
      if (sequence === pinSequence.current) setPins({ scope, keys })
    }),
  }
}
