import React from 'react'
import {
  ArrowSquareOut,
  ArrowsClockwise,
  ArrowsLeftRight,
  Basketball,
  Bell,
  CalendarBlank,
  CaretDown,
  CaretUp,
  ChartBar,
  ChatCircleText,
  Check,
  CheckCircle,
  CheckSquare,
  ClockCounterClockwise,
  CloudCheck,
  Coins,
  Copy,
  Crosshair,
  Crown,
  DeviceMobile,
  Dna,
  DiceFive,
  EnvelopeSimple,
  Flag,
  Flame,
  FolderOpen,
  Globe,
  HardDrives,
  Heartbeat,
  Info,
  Laptop,
  Lightning,
  List,
  LockKey,
  MagicWand,
  MagnifyingGlass,
  Megaphone,
  MoonStars,
  PaperPlaneTilt,
  Plus,
  Repeat,
  Scales,
  Scissors,
  ShareNetwork,
  ShieldCheck,
  ShieldWarning,
  SignOut,
  SlidersHorizontal,
  SoccerBall,
  Sparkle,
  Square,
  SquaresFour,
  Stack,
  Star,
  SunHorizon,
  Target,
  Ticket,
  Timer,
  Trash,
  Trophy,
  UserCircle,
  UsersThree,
  WarningCircle,
  X,
  XCircle,
} from '@phosphor-icons/react'

export type SemanticIconName =
  | 'overview'
  | 'picks'
  | 'rollover'
  | 'audit'
  | 'chat'
  | 'history'
  | 'profile'
  | 'admin'
  | 'sparkle'
  | 'sliders'
  | 'football'
  | 'basketball'
  | 'all_sports'
  | 'lightning'
  | 'check'
  | 'check_circle'
  | 'warning'
  | 'risk'
  | 'close'
  | 'error_circle'
  | 'ticket'
  | 'copy'
  | 'refresh'
  | 'swap'
  | 'chart'
  | 'trash'
  | 'bell'
  | 'logout'
  | 'menu'
  | 'trophy'
  | 'scale'
  | 'dna'
  | 'dice'
  | 'calendar'
  | 'moon'
  | 'sun'
  | 'send'
  | 'crown'
  | 'target'
  | 'scissors'
  | 'flag'
  | 'flame'
  | 'stopwatch'
  | 'star'
  | 'stack'
  | 'pulse'
  | 'coins'
  | 'mail'
  | 'lock'
  | 'info'
  | 'caret_down'
  | 'caret_up'
  | 'shield_check'
  | 'users'
  | 'mobile'
  | 'laptop'
  | 'server'
  | 'cloud'
  | 'megaphone'
  | 'globe'
  | 'external'
  | 'share'
  | 'plus'
  | 'check_square'
  | 'square'
  | 'crosshair'
  | 'folder'

export function UiIcon({
  name,
  size = 16,
  className = '',
  weight = 'duotone',
}: {
  name: SemanticIconName
  size?: number
  className?: string
  weight?: 'thin' | 'light' | 'regular' | 'bold' | 'fill' | 'duotone'
}) {
  const props = { size, className, weight }
  switch (name) {
    case 'overview':
      return <SquaresFour {...props} />
    case 'picks':
      return <MagicWand {...props} />
    case 'rollover':
      return <Repeat {...props} />
    case 'audit':
      return <MagnifyingGlass {...props} />
    case 'chat':
      return <ChatCircleText {...props} />
    case 'history':
      return <ClockCounterClockwise {...props} />
    case 'profile':
      return <UserCircle {...props} />
    case 'admin':
    case 'shield_check':
      return <ShieldCheck {...props} />
    case 'sparkle':
      return <Sparkle {...props} />
    case 'sliders':
      return <SlidersHorizontal {...props} />
    case 'football':
      return <SoccerBall {...props} />
    case 'basketball':
      return <Basketball {...props} />
    case 'all_sports':
    case 'stack':
      return <Stack {...props} />
    case 'lightning':
      return <Lightning {...props} />
    case 'check':
      return <Check {...props} weight="bold" />
    case 'check_circle':
      return <CheckCircle {...props} />
    case 'warning':
      return <WarningCircle {...props} />
    case 'risk':
      return <ShieldWarning {...props} />
    case 'close':
      return <X {...props} weight="bold" />
    case 'error_circle':
      return <XCircle {...props} />
    case 'ticket':
      return <Ticket {...props} />
    case 'copy':
      return <Copy {...props} />
    case 'refresh':
      return <ArrowsClockwise {...props} />
    case 'swap':
      return <ArrowsLeftRight {...props} />
    case 'chart':
      return <ChartBar {...props} />
    case 'trash':
      return <Trash {...props} />
    case 'bell':
      return <Bell {...props} />
    case 'logout':
      return <SignOut {...props} />
    case 'menu':
      return <List {...props} weight="bold" />
    case 'trophy':
      return <Trophy {...props} />
    case 'scale':
      return <Scales {...props} />
    case 'dna':
      return <Dna {...props} />
    case 'dice':
      return <DiceFive {...props} />
    case 'calendar':
      return <CalendarBlank {...props} />
    case 'moon':
      return <MoonStars {...props} />
    case 'sun':
      return <SunHorizon {...props} />
    case 'send':
      return <PaperPlaneTilt {...props} weight="fill" />
    case 'crown':
      return <Crown {...props} />
    case 'target':
      return <Target {...props} />
    case 'scissors':
      return <Scissors {...props} />
    case 'flag':
      return <Flag {...props} />
    case 'flame':
      return <Flame {...props} />
    case 'stopwatch':
      return <Timer {...props} />
    case 'star':
      return <Star {...props} />
    case 'pulse':
      return <Heartbeat {...props} />
    case 'coins':
      return <Coins {...props} />
    case 'mail':
      return <EnvelopeSimple {...props} />
    case 'lock':
      return <LockKey {...props} />
    case 'info':
      return <Info {...props} />
    case 'caret_down':
      return <CaretDown {...props} weight="bold" />
    case 'caret_up':
      return <CaretUp {...props} weight="bold" />
    case 'users':
      return <UsersThree {...props} />
    case 'mobile':
      return <DeviceMobile {...props} />
    case 'laptop':
      return <Laptop {...props} />
    case 'server':
      return <HardDrives {...props} />
    case 'cloud':
      return <CloudCheck {...props} />
    case 'megaphone':
      return <Megaphone {...props} />
    case 'globe':
      return <Globe {...props} />
    case 'external':
      return <ArrowSquareOut {...props} />
    case 'share':
      return <ShareNetwork {...props} />
    case 'plus':
      return <Plus {...props} weight="bold" />
    case 'check_square':
      return <CheckSquare {...props} />
    case 'square':
      return <Square {...props} />
    case 'crosshair':
      return <Crosshair {...props} />
    case 'folder':
      return <FolderOpen {...props} />
    default:
      return <Sparkle {...props} />
  }
}

export function CompactBanner({
  eyebrow,
  title,
  subtitle,
  actions,
  meta,
}: {
  eyebrow?: React.ReactNode
  title: React.ReactNode
  subtitle?: React.ReactNode
  actions?: React.ReactNode
  meta?: React.ReactNode
}) {
  return (
    <section className="relative overflow-hidden rounded-2xl bg-gradient-to-br from-[#123326] via-[#173f30] to-[#0d261c] text-white p-5 sm:p-6 border border-[#22503e] shadow-[0_6px_24px_rgba(15,25,20,0.12)]">
      <div
        className="absolute -right-16 -top-16 w-72 h-72 rounded-full bg-[radial-gradient(circle,rgba(223,255,70,0.14)_0%,rgba(223,255,70,0)_70%)] pointer-events-none"
        aria-hidden="true"
      />
      <div className="relative z-10 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="space-y-1.5 min-w-0">
          {eyebrow && (
            <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-white/8 border border-white/12 font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-[#dfff46] flex-wrap">
              {eyebrow}
            </div>
          )}
          <h2 className="text-xl sm:text-2xl font-extrabold tracking-[-0.03em] text-white m-0 leading-tight">
            {title}
          </h2>
          {subtitle && (
            <p className="text-xs sm:text-[13px] text-[#bfd1c5] m-0 leading-relaxed max-w-xl">
              {subtitle}
            </p>
          )}
          {meta && <div className="pt-1">{meta}</div>}
        </div>
        {actions && (
          <div className="flex items-center gap-2 flex-wrap shrink-0">{actions}</div>
        )}
      </div>
    </section>
  )
}

export function MetricTile({
  label,
  value,
  tone = 'default',
  hint,
}: {
  label: string
  value: React.ReactNode
  tone?: 'default' | 'accent' | 'emerald' | 'dark'
  hint?: string
}) {
  const isDark = tone === 'dark'
  return (
    <div
      className={`rounded-2xl p-3.5 sm:p-4 border transition-shadow duration-150 ${
        isDark
          ? 'bg-white/10 border-white/15 text-white'
          : 'bg-white border-[#dce2dc] text-[#0f1914] shadow-[0_1px_3px_rgba(15,25,20,0.04)] hover:shadow-[0_4px_12px_rgba(15,25,20,0.06)]'
      }`}
    >
      <div
        className={`text-[10px] font-mono font-semibold uppercase tracking-[0.08em] truncate ${
          isDark ? 'text-[#b4d4bd]' : 'text-[#6a7a72]'
        }`}
      >
        {label}
      </div>
      <div
        className={`text-lg sm:text-2xl font-extrabold font-mono tabular-nums tracking-tight leading-tight mt-1 truncate ${
          tone === 'accent'
            ? 'text-[#dfff46]'
            : tone === 'emerald'
            ? 'text-[#0e8a5c]'
            : isDark
            ? 'text-white'
            : 'text-[#0f1914]'
        }`}
      >
        {value}
      </div>
      {hint && (
        <div className={`text-[10px] mt-1 truncate ${isDark ? 'text-[#b4d4bd]' : 'text-[#6a7a72]'}`}>
          {hint}
        </div>
      )}
    </div>
  )
}

export type PillVariant = 'verified' | 'risk' | 'clean' | 'pending' | 'won' | 'lost' | 'void' | 'neutral'

const PILL_STYLES: Record<PillVariant, string> = {
  verified: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  clean: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  won: 'bg-emerald-100 text-emerald-900 border-emerald-300',
  risk: 'bg-rose-50 text-rose-700 border-rose-200',
  lost: 'bg-rose-100 text-rose-800 border-rose-300',
  pending: 'bg-amber-50 text-amber-800 border-amber-200',
  void: 'bg-zinc-100 text-zinc-700 border-zinc-200',
  neutral: 'bg-[#f4f7f5] text-[#35483f] border-[#dce4de]',
}

export function StatusPill({
  variant = 'neutral',
  icon,
  children,
}: {
  variant?: PillVariant
  icon?: SemanticIconName
  children: React.ReactNode
}) {
  return (
    <span
      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[10px] font-mono font-bold leading-tight whitespace-nowrap ${PILL_STYLES[variant]}`}
    >
      {icon && <UiIcon name={icon} size={11} />}
      <span>{children}</span>
    </span>
  )
}
