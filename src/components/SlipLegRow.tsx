import type { SlipLeg } from '../types'
import { StatusPill, UiIcon } from './ui/PremiumPrimitives'

interface Props {
  leg: SlipLeg
  index: number
  onInspect?: () => void
  onChangeMarket?: () => void
  onQuickSwap?: (swap: NonNullable<SlipLeg['closestSwap']>) => void
  onRemove?: () => void
}

export function SlipLegRow({ leg, index, onInspect, onChangeMarket, onQuickSwap, onRemove }: Props) {
  const parts = leg.matchLabel.split(' vs ')
  const home = parts[0] || leg.matchLabel
  const away = parts[1] || ''

  const hasOpta = leg.hasOptaData !== false && !leg.rationale?.includes('No live match stats') && !leg.rationale?.includes('not available')
  const isNoOpta = leg.hasOptaData === false

  return (
    <div className="p-3.5 sm:p-4 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2.5 bg-white hover:bg-[#fafbfa] transition-colors border-b border-[#e5e9e3] last:border-b-0 font-sans">
      <div className="flex-1 min-w-0 space-y-1">
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className="w-5 h-5 rounded-full bg-[#16201c] text-[#dfff46] inline-grid place-items-center text-[10px] font-mono font-bold shrink-0">
            {index + 1}
          </span>
          <span className="text-[10px] font-mono text-[#84918a] tracking-wider uppercase font-semibold">
            {leg.sport || 'FOOTBALL'}
          </span>
          {isNoOpta ? (
            <StatusPill variant="pending" icon="warning">Odds Check Only</StatusPill>
          ) : hasOpta ? (
            <StatusPill variant="verified" icon="check_circle">Audited</StatusPill>
          ) : null}
          {leg.trapWarning && (
            <StatusPill variant="risk" icon="risk">Risk Alert</StatusPill>
          )}
        </div>

        <div className="text-sm sm:text-base font-extrabold text-[#16201c] tracking-tight break-words">
          {away ? (
            <>
              {home} <span className="text-[#84918a] font-normal text-xs">vs</span> {away}
            </>
          ) : (
            leg.matchLabel
          )}
        </div>

        <div className="flex items-center gap-2 flex-wrap text-xs text-[#53625b]">
          <span className="font-extrabold text-[#16201c]">{leg.market}</span>
          <span>·</span>
          <span className={isNoOpta ? 'text-amber-700 font-bold' : 'text-emerald-700 font-bold'}>
            {isNoOpta ? 'Limited Stats' : `${Math.round(leg.probability)}% Est. Chance`}
          </span>

          {leg.wasSwapped && leg.previousMarket && (
            <StatusPill variant="pending" icon="swap">
              From {leg.previousMarket}
            </StatusPill>
          )}
        </div>

        {leg.rationale && (
          <p className="text-[11px] text-[#53625b] leading-snug pt-0.5 m-0">
            {leg.rationale}
          </p>
        )}
        {leg.closestSwap && onQuickSwap && (leg.probability < 62 || Boolean(leg.trapWarning)) && (
          <div className="pt-1">
            <button
              type="button"
              onClick={() => onQuickSwap(leg.closestSwap!)}
              className="px-2.5 py-1 rounded-lg text-[11px] font-extrabold bg-[#183b2d] hover:bg-[#22523f] text-[#dfff46] cursor-pointer inline-flex items-center gap-1.5 shadow-2xs"
            >
              <UiIcon name="swap" size={12} />
              <span>
                Closest Reliable Swap: {leg.closestSwap.market} (@{leg.closestSwap.odds.toFixed(2)} · {Math.round(leg.closestSwap.probability * 100)}%)
              </span>
            </button>
          </div>
        )}
      </div>

      <div className="flex sm:flex-col items-center sm:items-end justify-between w-full sm:w-auto gap-2 shrink-0 pt-1 sm:pt-0">
        <div className="font-mono font-extrabold text-lg sm:text-xl text-[#16201c]">
          @{leg.odds.toFixed(2)}
        </div>
        <div className="flex items-center gap-1.5 flex-wrap justify-end">
          {onInspect && (
            <button
              onClick={onInspect}
              className="chip py-1 px-2.5 text-[11px] font-semibold cursor-pointer"
            >
              <UiIcon name="chart" size={12} className="text-emerald-600" />
              <span>Stats</span>
            </button>
          )}
          {onChangeMarket && (
            <button
              onClick={onChangeMarket}
              className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-[#eef5f1] hover:bg-[#dfeee5] text-[#183b2d] border border-[#c7ded0] cursor-pointer inline-flex items-center gap-1"
            >
              <UiIcon name="swap" size={12} />
              <span>Swap</span>
            </button>
          )}
          {onRemove && (
            <button
              onClick={onRemove}
              className="px-2.5 py-1 rounded-lg text-[11px] font-semibold text-rose-600 hover:bg-rose-50 border border-rose-200 cursor-pointer inline-flex items-center gap-1"
            >
              <UiIcon name="trash" size={12} />
              <span>Drop</span>
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
