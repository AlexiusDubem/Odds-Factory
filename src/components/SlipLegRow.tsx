import type { SlipLeg } from '../types'

interface Props {
  leg: SlipLeg
  index: number
  onInspect?: () => void
  onChangeMarket?: () => void
  onRemove?: () => void
}

export function SlipLegRow({ leg, index, onInspect, onChangeMarket, onRemove }: Props) {
  const parts = leg.matchLabel.split(' vs ')
  const home = parts[0] || leg.matchLabel
  const away = parts[1] || ''

  const hasOpta = leg.hasOptaData !== false && !leg.rationale?.includes('No live Opta')
  const isNoOpta = leg.hasOptaData === false || leg.rationale?.includes('No live Opta')

  return (
    <div className="p-4 sm:p-5 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 bg-white hover:bg-[#fafbfa] transition-colors border-b border-[#e5e9e3] last:border-b-0 font-sans">
      <div className="flex-1 min-w-0 space-y-1.5">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="w-5 h-5 rounded-full bg-[#16201c] text-[#dfff46] inline-grid place-items-center text-[10px] font-mono font-bold shrink-0">
            {index + 1}
          </span>
          <span className="text-[10px] font-mono text-[#84918a] tracking-wider uppercase font-semibold">
            {leg.sport || 'FOOTBALL'}
          </span>
          {isNoOpta ? (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200 text-[10px] font-bold">
              <i className="fa-solid fa-triangle-exclamation text-[9px]" />
              No Opta Data
            </span>
          ) : hasOpta ? (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-800 border border-emerald-200 text-[10px] font-bold">
              <i className="fa-solid fa-check-double text-[9px]" />
              Opta Audited
            </span>
          ) : null}
          {leg.trapWarning && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-rose-50 text-rose-700 border border-rose-200 text-[10px] font-bold">
              <i className="fa-solid fa-shield-exclamation text-[9px]" />
              Risk Alert
            </span>
          )}
        </div>

        <div className="text-base font-extrabold text-[#16201c] tracking-tight">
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
            {isNoOpta ? 'Unverified (No Opta Feed)' : `${Math.round(leg.probability)}% Opta Win Chance`}
          </span>

          {leg.wasSwapped && leg.previousMarket && (
            <span className="pill text-[10px] bg-amber-50 text-amber-800 border border-amber-200">
              <i className="fa-solid fa-arrow-right-arrow-left text-[9px] mr-1" />
              Swapped from {leg.previousMarket}
            </span>
          )}
        </div>

        {leg.rationale && (
          <p className="text-xs text-[#53625b] leading-relaxed font-normal pt-0.5 m-0">
            {leg.rationale}
          </p>
        )}
        {leg.optaSummary && (
          <div className="text-[10px] font-mono text-[#71807a]">
            {leg.optaSummary}
          </div>
        )}
      </div>

      <div className="flex sm:flex-col items-center sm:items-end justify-between w-full sm:w-auto gap-2 shrink-0">
        <div className="font-mono font-extrabold text-xl text-[#16201c]">
          @{leg.odds.toFixed(2)}
        </div>
        <div className="flex items-center gap-1.5 mt-1 flex-wrap justify-end">
          {onInspect && (
            <button
              onClick={onInspect}
              className="chip py-1 px-2.5 text-[11px] font-semibold cursor-pointer"
              title="View full Opta stats and why this pick matters"
            >
              <i className="fa-solid fa-chart-simple text-emerald-600 mr-1 text-[10px]" />
              Inspect
            </button>
          )}
          {onChangeMarket && (
            <button
              onClick={onChangeMarket}
              className="px-2.5 py-1 rounded-full text-[11px] font-bold bg-[#eef5f1] hover:bg-[#dfeee5] text-[#183b2d] border border-[#c7ded0] cursor-pointer transition-colors"
              title="Switch this match to another SportyBet market"
            >
              <i className="fa-solid fa-arrows-rotate mr-1 text-[10px]" />
              Change Market
            </button>
          )}
          {onRemove && (
            <button
              onClick={onRemove}
              className="chip py-1 px-2.5 text-[11px] font-semibold text-rose-600 hover:text-rose-800 hover:bg-rose-50 cursor-pointer"
              title="Drop this pick from ticket"
            >
              <i className="fa-solid fa-trash-can text-[10px] mr-1" />
              Drop
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
