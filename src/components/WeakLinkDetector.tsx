import type { SmartDropResult } from '../engine/smartDropping'
import { StatusPill, UiIcon } from './ui/PremiumPrimitives'

interface Props {
  smartDropResult: SmartDropResult | null;
  onApplyDrops: (legIds: string[]) => void;
  onCancel: () => void;
}

export function WeakLinkDetector({ smartDropResult, onApplyDrops, onCancel }: Props) {
  if (!smartDropResult || smartDropResult.droppedLegs.length === 0) return null;

  return (
    <div className="card p-4 sm:p-5 border border-rose-200 bg-[#fffdfd] rounded-2xl shadow-xs mb-4 animate-in fade-in slide-in-from-top-3 duration-300 font-sans space-y-3">
      <div className="flex items-center justify-between flex-wrap gap-2 pb-2.5 border-b border-rose-100">
        <div className="flex items-center gap-2">
          <UiIcon name="risk" size={18} className="text-rose-600" />
          <h3 className="text-base font-extrabold text-[#16201c] tracking-tight m-0">
            Risky Picks Detected
          </h3>
        </div>
        <StatusPill variant="risk" icon="warning">
          {smartDropResult.droppedLegs.length} Flagged
        </StatusPill>
      </div>

      <div className="space-y-2">
        {smartDropResult.droppedLegs.map((drop, idx) => (
          <div
            key={drop.legId}
            className="p-3 bg-white border border-[#e4e9e3] rounded-xl flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2.5 shadow-2xs"
          >
            <div className="flex items-start gap-2.5 min-w-0">
              <span className="w-5 h-5 rounded-full bg-rose-100 text-rose-700 font-bold text-[10px] inline-grid place-items-center shrink-0 mt-0.5">
                {idx + 1}
              </span>
              <div className="space-y-0.5 min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <h4 className="font-extrabold text-[#16201c] text-xs sm:text-sm m-0">{drop.matchLabel}</h4>
                  {drop.hasOptaData === false && (
                    <StatusPill variant="pending">Limited Stats</StatusPill>
                  )}
                </div>
                <div className="flex items-center gap-2 text-xs flex-wrap">
                  <span className="font-bold text-rose-700">{drop.market}</span>
                  <span className="text-[#84918a]">·</span>
                  <span className="font-mono text-[#71807a] text-[11px]">
                    {drop.hasOptaData === false
                      ? 'Odds-only risk estimate'
                      : `Model−Book: ${drop.ev >= 0 ? `+${Math.round(drop.ev * 100)}%` : `${Math.round(drop.ev * 100)}%`}`}
                  </span>
                </div>
                {drop.trapWarning && (
                  <p className="text-[11px] font-bold text-rose-700 mt-0.5 flex items-center gap-1 m-0">
                    <UiIcon name="warning" size={12} />
                    <span>{drop.trapWarning}</span>
                  </p>
                )}
                <p className="text-[11px] text-[#53625b] leading-snug m-0">{drop.rationale}</p>
              </div>
            </div>

            <div className="shrink-0 text-right sm:border-l sm:border-[#e4e9e3] sm:pl-3">
              <span className="text-[10px] font-mono text-[#84918a] uppercase block">Upset Risk</span>
              <span className="font-mono font-bold text-sm text-rose-600">
                {Math.round(drop.volatility * 100)}%
              </span>
            </div>
          </div>
        ))}
      </div>

      <div className="result-bar flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
        <div>
          <div className="eyebrow">After Dropping Risky Games</div>
          <div className="flex items-center gap-3 text-xs font-mono mt-1">
            <div>
              <span className="text-[#84918a] block text-[10px]">Before</span>
              <span className="line-through text-[#71807a]">
                {(smartDropResult.optimizedSlip.combinedOdds + smartDropResult.droppedLegs.reduce((a, b) => a + b.oddsReduction, 0)).toFixed(2)}x
              </span>
            </div>
            <span className="text-[#84918a]">→</span>
            <div>
              <span className="text-[#84918a] block text-[10px]">New Odds</span>
              <b className="text-emerald-800 text-sm">{smartDropResult.optimizedSlip.combinedOdds.toFixed(2)}x</b>
            </div>
            <div className="border-l border-[#dbe8d6] pl-3">
              <span className="text-[#84918a] block text-[10px]">Hit Boost</span>
              <b className="text-emerald-800 text-sm">+{Math.round(smartDropResult.droppedLegs.reduce((a, b) => a + b.sspIncrease, 0) * 100)}%</b>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2 w-full sm:w-auto">
          <button
            onClick={onCancel}
            className="chip font-bold text-xs flex-1 sm:flex-none justify-center"
          >
            Keep All
          </button>
          <button
            onClick={() => onApplyDrops(smartDropResult.droppedLegs.map((l) => l.legId))}
            className="primary-btn py-2 px-4 text-xs font-bold flex-1 sm:flex-none justify-center cursor-pointer"
          >
            <UiIcon name="scissors" size={14} className="text-[#dfff46]" />
            <span>Drop Risky</span>
          </button>
        </div>
      </div>
    </div>
  )
}
