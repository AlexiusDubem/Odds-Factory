import type { SlipHealth } from '../engine/smartDropping'
import { UiIcon } from './ui/PremiumPrimitives'

interface Props {
  health: SlipHealth;
}

export function HealthScoreCard({ health }: Props) {
  const isHealthy = health.overallScore >= 70
  const isModerate = health.overallScore >= 50
  const deg = Math.round((health.overallScore / 100) * 360)

  return (
    <div className="card p-4 sm:p-5 border border-[#e4e9e3] bg-white rounded-2xl shadow-xs space-y-3.5 font-sans">
      <div className="flex items-center justify-between gap-3 border-b border-[#e4e9e3] pb-3">
        <div>
          <div className="eyebrow flex items-center gap-1.5">
            <UiIcon name="pulse" size={14} className="text-emerald-600" />
            <span>Slip Health</span>
          </div>
          <h3 className="text-base sm:text-lg font-extrabold text-[#16201c] tracking-tight mt-0.5">
            Strength: <span className={isHealthy ? 'text-emerald-700' : isModerate ? 'text-amber-600' : 'text-rose-600'}>{health.overallScore}/100</span>
          </h3>
        </div>

        <div
          className="w-12 h-12 rounded-full flex items-center justify-center shrink-0 shadow-xs"
          style={{
            background: `conic-gradient(#dfff46 0deg ${deg}deg, #e4e9e3 ${deg}deg 360deg)`,
          }}
        >
          <div className="w-9 h-9 rounded-full bg-white flex flex-col items-center justify-center">
            <span className="font-extrabold text-xs text-[#16201c] leading-none">{health.overallScore}</span>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        <div className="p-2.5 rounded-xl bg-[#fbfcf9] border border-[#e4e9e3]">
          <span className="text-[10px] font-mono uppercase text-[#84918a] block">Risk</span>
          <b className={`text-sm font-extrabold mt-0.5 block ${health.riskScore > 75 ? 'text-rose-600' : health.riskScore > 45 ? 'text-amber-600' : 'text-emerald-700'}`}>
            {health.riskScore > 75 ? 'High Risk' : health.riskScore > 45 ? 'Medium' : 'Low Risk'}
          </b>
        </div>

        <div className="p-2.5 rounded-xl bg-[#fbfcf9] border border-[#e4e9e3]">
          <span className="text-[10px] font-mono uppercase text-[#84918a] block">Balance</span>
          <b className="text-sm font-mono font-extrabold text-[#16201c] mt-0.5 block">
            {health.stabilityScore}%
          </b>
        </div>

        <div className="p-2.5 rounded-xl bg-[#fbfcf9] border border-[#e4e9e3]">
          <span className="text-[10px] font-mono uppercase text-[#84918a] block">Data Coverage</span>
          <b className="text-sm font-mono font-extrabold text-emerald-700 mt-0.5 block">
            {health.dataCoveragePct ?? health.confidenceScore}%
          </b>
        </div>

        <div className="p-2.5 rounded-xl bg-[#fbfcf9] border border-[#e4e9e3]">
          <span className="text-[10px] font-mono uppercase text-[#84918a] block">Value</span>
          <b className="text-sm font-mono font-extrabold text-emerald-700 mt-0.5 block">
            {health.valueScore}%
          </b>
        </div>
      </div>
    </div>
  )
}
