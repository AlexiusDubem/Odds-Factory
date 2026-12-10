/**
 * UpdatePrompt
 * ─────────────
 * Detects when the service worker has downloaded a new version of the app
 * and shows a polished bottom-sheet banner prompting the user to reload.
 *
 * Uses vite-plugin-pwa's `useRegisterSW` hook which is generated at build time.
 * Works on all browsers / installed PWAs on iOS and Android.
 */

import { useRegisterSW } from 'virtual:pwa-register/react'
import { useState, useEffect } from 'react'
import { UiIcon } from './ui/PremiumPrimitives'

export function UpdatePrompt() {
  const {
    needRefresh: [needRefresh],
    updateServiceWorker,
  } = useRegisterSW()

  const [dismissed, setDismissed] = useState(false)

  // Auto-dismiss if user ignores for 30 s (they'll see it again next open)
  useEffect(() => {
    if (!needRefresh) return
    const t = setTimeout(() => setDismissed(true), 30_000)
    return () => clearTimeout(t)
  }, [needRefresh])

  if (!needRefresh || dismissed) return null

  return (
    <div
      role="alert"
      aria-live="polite"
      className="fixed bottom-32 sm:bottom-8 left-1/2 -translate-x-1/2 z-[9999] w-[calc(100%-2rem)] max-w-sm"
      style={{ animation: 'slideUpFade 0.35s cubic-bezier(0.34,1.56,0.64,1) both' }}
    >
      <style>{`
        @keyframes slideUpFade {
          from { opacity: 0; transform: translate(-50%, 24px); }
          to   { opacity: 1; transform: translate(-50%, 0); }
        }
      `}</style>

      <div className="flex items-center gap-3 bg-slate-900 text-white rounded-2xl shadow-2xl shadow-black/40 px-4 py-3.5 border border-white/10">
        <div className="shrink-0 w-9 h-9 rounded-xl bg-green-500/20 flex items-center justify-center">
          <UiIcon name="refresh" size={16} className="text-green-400" />
        </div>

        <div className="flex-1 min-w-0">
          <p className="text-sm font-bold leading-tight m-0">Update available</p>
          <p className="text-xs text-slate-400 leading-tight mt-0.5 m-0">Reload to get the latest build</p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            onClick={() => setDismissed(true)}
            className="text-slate-400 hover:text-slate-200 transition-colors p-1 cursor-pointer"
            aria-label="Dismiss"
          >
            <UiIcon name="close" size={14} />
          </button>
          <button
            onClick={() => updateServiceWorker(true)}
            className="bg-green-500 hover:bg-green-400 active:scale-95 transition-all text-white text-xs font-black px-3 py-1.5 rounded-lg shadow-lg shadow-green-500/30 whitespace-nowrap"
          >
            Update now
          </button>
        </div>
      </div>
    </div>
  )
}
