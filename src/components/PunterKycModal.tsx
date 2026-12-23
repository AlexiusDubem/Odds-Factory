import React from 'react'
import { UiIcon } from './ui/PremiumPrimitives'

export interface PunterDna {
  playstyle: 'banker' | 'goals' | 'corners' | 'winner' | 'all'
  preferredLeague: 'ucl_major' | 'all'
  targetProfile: 'safe' | 'balanced' | 'daring'
  completed: boolean
}

export const DEFAULT_PUNTER_DNA: PunterDna = {
  playstyle: 'banker',
  preferredLeague: 'ucl_major',
  targetProfile: 'safe',
  completed: false,
}

interface Props {
  isOpen: boolean
  currentDna: PunterDna
  onSave: (dna: PunterDna) => void
  onClose: () => void
}

export function PunterKycModal({ isOpen, currentDna, onSave, onClose }: Props) {
  const [dna, setDna] = React.useState<PunterDna>(currentDna)

  React.useEffect(() => {
    if (isOpen) setDna(currentDna)
  }, [isOpen, currentDna])

  if (!isOpen) return null

  const handleSave = () => {
    const updated: PunterDna = { ...dna, completed: true }
    try {
      localStorage.setItem('odds_factory_punter_dna', JSON.stringify(updated))
    } catch {}
    onSave(updated)
    onClose()
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-[#0f1914]/55 backdrop-blur-[2px] animate-in fade-in duration-150"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="bg-white border border-[#dce2dc] rounded-2xl max-w-md w-full shadow-2xl overflow-hidden font-sans max-h-[92dvh] flex flex-col"
      >
        {/* Header */}
        <div className="px-5 py-4 bg-[#123326] text-white flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="w-8 h-8 rounded-xl bg-white/10 text-[#dfff46] flex items-center justify-center shrink-0">
              <UiIcon name="dna" size={16} />
            </span>
            <h2 className="text-base font-extrabold tracking-tight m-0 truncate">
              Preferences
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="w-8 h-8 rounded-lg bg-white/10 hover:bg-white/20 text-white flex items-center justify-center cursor-pointer transition-colors shrink-0"
          >
            <UiIcon name="close" size={14} />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 space-y-5 overflow-y-auto">
          {/* 1. Preferred Markets */}
          <div className="space-y-2">
            <label className="block text-[11px] font-mono font-bold uppercase tracking-[0.08em] text-[#5d6e66]">
              Markets
            </label>
            <div className="grid grid-cols-2 gap-2">
              {[
                { id: 'banker', label: 'Double Chance & 1UP', icon: 'shield_check' as const },
                { id: 'goals', label: 'Over / Unders', icon: 'football' as const },
                { id: 'corners', label: 'Corners', icon: 'flag' as const },
                { id: 'winner', label: '1X2 & 2UP', icon: 'trophy' as const },
              ].map((opt) => {
                const active = dna.playstyle === opt.id
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setDna({ ...dna, playstyle: opt.id as PunterDna['playstyle'] })}
                    className={`px-3 py-2.5 rounded-[10px] border text-left transition-all cursor-pointer flex items-center gap-2 text-xs font-bold ${
                      active
                        ? 'bg-[#123326] text-[#dfff46] border-[#123326] shadow-xs'
                        : 'bg-[#f5f7f4] hover:bg-[#ebf0ea] text-[#0f1914] border-[#dce2dc]'
                    }`}
                  >
                    <UiIcon name={opt.icon} size={14} className={active ? 'text-[#dfff46]' : 'text-[#5d6e66]'} />
                    <span className="truncate">{opt.label}</span>
                  </button>
                )
              })}
            </div>
          </div>

          {/* 2. Leagues */}
          <div className="space-y-2">
            <label className="block text-[11px] font-mono font-bold uppercase tracking-[0.08em] text-[#5d6e66]">
              Leagues
            </label>
            <div className="grid grid-cols-2 gap-2">
              {[
                { id: 'ucl_major', label: 'Top 10 Leagues', icon: 'crown' as const },
                { id: 'all', label: 'All Leagues', icon: 'globe' as const },
              ].map((opt) => {
                const active = dna.preferredLeague === opt.id
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setDna({ ...dna, preferredLeague: opt.id as PunterDna['preferredLeague'] })}
                    className={`px-3 py-2.5 rounded-[10px] border text-center transition-all cursor-pointer flex items-center justify-center gap-2 text-xs font-bold ${
                      active
                        ? 'bg-[#123326] text-[#dfff46] border-[#123326] shadow-xs'
                        : 'bg-[#f5f7f4] hover:bg-[#ebf0ea] text-[#0f1914] border-[#dce2dc]'
                    }`}
                  >
                    <UiIcon name={opt.icon} size={14} className={active ? 'text-[#dfff46]' : 'text-[#5d6e66]'} />
                    <span>{opt.label}</span>
                  </button>
                )
              })}
            </div>
          </div>

          {/* 3. Risk */}
          <div className="space-y-2">
            <label className="block text-[11px] font-mono font-bold uppercase tracking-[0.08em] text-[#5d6e66]">
              Risk
            </label>
            <div className="grid grid-cols-3 gap-2">
              {[
                { id: 'safe', label: 'Safe', sub: '2–4 odds' },
                { id: 'balanced', label: 'Medium', sub: '5–10 odds' },
                { id: 'daring', label: 'Risky', sub: '15–30 odds' },
              ].map((opt) => {
                const active = dna.targetProfile === opt.id
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setDna({ ...dna, targetProfile: opt.id as PunterDna['targetProfile'] })}
                    className={`py-2.5 px-2 text-center rounded-[10px] border transition-all cursor-pointer ${
                      active
                        ? 'bg-[#123326] text-[#dfff46] border-[#123326] shadow-xs'
                        : 'bg-[#f5f7f4] hover:bg-[#ebf0ea] text-[#0f1914] border-[#dce2dc]'
                    }`}
                  >
                    <div className="font-extrabold text-xs">{opt.label}</div>
                    <div className={`text-[10px] font-mono mt-0.5 tabular-nums ${active ? 'text-[#c7d8cc]' : 'text-[#5d6e66]'}`}>
                      {opt.sub}
                    </div>
                  </button>
                )
              })}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-[#eaeeea] bg-[#f8faf8] flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="h-9 px-4 rounded-[10px] text-xs font-bold text-[#5d6e66] hover:bg-[#e8ede8] cursor-pointer transition-colors"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleSave}
            className="h-9 px-5 rounded-[10px] bg-[#123326] hover:bg-[#1a4735] text-[#dfff46] font-extrabold text-xs shadow-xs cursor-pointer flex items-center gap-1.5 transition-colors"
          >
            <UiIcon name="check" size={13} />
            <span>Save</span>
          </button>
        </div>
      </div>
    </div>
  )
}
