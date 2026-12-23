import type { Slip } from '../types'
import { UiIcon } from './ui/PremiumPrimitives'

interface Props {
  slip: Slip
  onClose: () => void
}

export function TicketPreviewModal({ slip, onClose }: Props) {
  const stakeSuggestion = Math.max(1, Math.round((slip.survivalProbability / 100) * 5))

  return (
    <div
      role="dialog"
      aria-modal="true"
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/45 backdrop-blur-xs animate-in fade-in duration-200"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="relative w-full max-w-md bg-white rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[92dvh] border border-[#e4e9e3] font-sans"
      >
        <div className="p-4 bg-[#123326] text-white flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <img src="/logo.png" alt="Odds Factory" className="w-7 h-7 object-contain rounded-lg" />
            <div className="min-w-0">
              <div className="text-[10px] font-mono uppercase tracking-[0.08em] text-[#dfff46]">Slip Preview</div>
              <h2 className="text-sm font-extrabold text-white tracking-tight m-0 truncate">{slip.name}</h2>
            </div>
          </div>
          <button
            onClick={onClose}
            className="w-8 h-8 rounded-lg bg-white/10 hover:bg-white/20 text-white flex items-center justify-center cursor-pointer shrink-0"
          >
            <UiIcon name="close" size={14} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-3.5 space-y-2 bg-[#fbfcf9]">
          {slip.legs.map((leg, idx) => (
            <div
              key={leg.id}
              className="bg-white rounded-xl p-3 border border-[#e4e9e3] shadow-2xs flex flex-col gap-1"
            >
              <div className="flex justify-between items-start gap-2">
                <div>
                  <div className="text-[10px] font-mono text-[#84918a] uppercase flex items-center gap-1.5">
                    <span className="w-4 h-4 rounded-full bg-[#16201c] text-[#dfff46] inline-grid place-items-center text-[9px] font-bold">
                      {idx + 1}
                    </span>
                    <span>{leg.sport || 'FOOTBALL'}</span>
                  </div>
                  <p className="text-xs sm:text-sm font-extrabold text-[#16201c] mt-0.5 m-0">{leg.matchLabel}</p>
                </div>
                <span className="pill text-[10px] bg-[#f4f6f2] text-[#53625b] border border-[#e4e9e3] shrink-0">
                  {leg.probability}%
                </span>
              </div>

              <div className="flex justify-between items-center pt-1.5 border-t border-[#f4f6f2]">
                <span className="text-xs font-extrabold text-[#183b2d]">{leg.market}</span>
                <span className="font-mono font-extrabold text-sm text-[#16201c]">@{leg.odds.toFixed(2)}x</span>
              </div>
            </div>
          ))}
        </div>

        <div className="p-4 border-t border-[#e4e9e3] bg-white space-y-2.5 shrink-0">
          <div className="grid grid-cols-2 gap-2.5">
            <div className="p-2.5 rounded-xl bg-[#fbfcf9] border border-[#e4e9e3] text-center">
              <span className="text-[10px] font-mono uppercase text-[#84918a] block">Total Odds</span>
              <b className="text-lg font-mono font-extrabold text-[#16201c]">{slip.combinedOdds.toFixed(2)}x</b>
            </div>
            <div className="p-2.5 rounded-xl bg-[#fbfcf9] border border-[#e4e9e3] text-center">
              <span className="text-[10px] font-mono uppercase text-[#84918a] block">Est. Survival</span>
              <b className="text-lg font-mono font-extrabold text-emerald-800">
                {slip.survivalProbability < 0.1 ? '<0.1' : slip.survivalProbability.toFixed(1)}%
              </b>
            </div>
          </div>

          <div className="flex items-center justify-between p-2.5 bg-[#edf4e9] border border-[#dbe8d6] rounded-xl text-xs text-[#1d5d3d]">
            <span className="font-semibold flex items-center gap-1.5">
              <UiIcon name="coins" size={14} className="text-[#183b2d]" /> Unit Sizing
            </span>
            <b className="font-bold">{stakeSuggestion}u (~₦{(stakeSuggestion * 500).toLocaleString()})</b>
          </div>

          <button
            onClick={onClose}
            className="primary-btn w-full py-2.5 text-xs font-bold justify-center cursor-pointer"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  )
}
