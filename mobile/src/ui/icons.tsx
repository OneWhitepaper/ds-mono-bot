import { createElement as h } from 'react'
import Svg, { Circle, Path, Rect } from 'react-native-svg'
import { useTheme } from './tokens.ts'
import { MOMO_MARK_EYES, MOMO_MARK_PATH, MOMO_MARK_STROKE_WIDTH, MOMO_MARK_VIEWBOX } from '../../../ds-bot/src/shared/brand.js'

// The same icons as ds-bot/src/client/icons.js, ported to react-native-svg:
// viewBox 0 0 20 20, stroke currentColor-equivalent (the `color` prop), round caps.
interface IconProps { size?: number; color?: string }
const use = (color: string | undefined, fallback: string) => color ?? fallback

export function ChevronLeftIcon({ size = 20, color }: IconProps) {
  const { p } = useTheme()
  return h(Svg, { width: size, height: size, viewBox: '0 0 20 20', fill: 'none', stroke: use(color, p.ink2), strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' },
    h(Path, { d: 'M12.5 4.5L7 10l5.5 5.5' }))
}
export function ChevronRightIcon({ size = 20, color }: IconProps) {
  const { p } = useTheme()
  return h(Svg, { width: size, height: size, viewBox: '0 0 20 20', fill: 'none', stroke: use(color, p.ink2), strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' },
    h(Path, { d: 'M7.5 4.5L13 10l-5.5 5.5' }))
}
// Android's own way back: a full arrow, where iOS and the desktop use the chevron.
export function ArrowBackIcon({ size = 20, color }: IconProps) {
  const { p } = useTheme()
  return h(Svg, { width: size, height: size, viewBox: '0 0 20 20', fill: 'none', stroke: use(color, p.ink2), strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' },
    h(Path, { d: 'M16.5 10h-13M9 4.5L3.5 10 9 15.5' }))
}
export function MenuIcon({ size = 20, color }: IconProps) {
  const { p } = useTheme()
  return h(Svg, { width: size, height: size, viewBox: '0 0 20 20', fill: 'none', stroke: use(color, p.ink2), strokeWidth: 1.6, strokeLinecap: 'round' },
    h(Path, { d: 'M3 6.5h14M3 13.5h9' }))
}
export function CopyIcon({ size = 20, color }: IconProps) {
  const { p } = useTheme()
  return h(Svg, { width: size, height: size, viewBox: '0 0 20 20', fill: 'none', stroke: use(color, p.ink2), strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' },
    h(Rect, { x: 7, y: 7, width: 10, height: 10, rx: 2.4 }), h(Path, { d: 'M13 4.6A1.8 1.8 0 0 0 11.2 3H5a2 2 0 0 0-2 2v6.2A1.8 1.8 0 0 0 4.6 13' }))
}
export function SelectTextIcon({ size = 20, color }: IconProps) {
  const { p } = useTheme()
  return h(Svg, { width: size, height: size, viewBox: '0 0 20 20', fill: 'none', stroke: use(color, p.ink2), strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' },
    h(Path, { d: 'M4 3h2.2A1.8 1.8 0 0 1 8 4.8v10.4A1.8 1.8 0 0 1 6.2 17H4M12 3H9.8A1.8 1.8 0 0 0 8 4.8M12 17H9.8A1.8 1.8 0 0 1 8 15.2M12.5 7H16M12.5 10H17M12.5 13H15' }))
}
export function TrashIcon({ size = 20, color }: IconProps) {
  const { p } = useTheme()
  return h(Svg, { width: size, height: size, viewBox: '0 0 20 20', fill: 'none', stroke: use(color, p.ink3), strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' },
    h(Path, { d: 'M3.5 5.5h13M8 5.5V4.2A1.2 1.2 0 0 1 9.2 3h1.6A1.2 1.2 0 0 1 12 4.2v1.3M5.2 5.5l.7 10a1.6 1.6 0 0 0 1.6 1.5h5a1.6 1.6 0 0 0 1.6-1.5l.7-10M8.4 8.8v5M11.6 8.8v5' }))
}
export function FolderIcon({ size = 20, color }: IconProps) {
  const { p } = useTheme()
  return h(Svg, { width: size, height: size, viewBox: '0 0 20 20', fill: 'none', stroke: use(color, p.ink2), strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' },
    h(Path, { d: 'M3 14.5v-9A1.5 1.5 0 0 1 4.5 4h3.2l1.8 2h6A1.5 1.5 0 0 1 17 7.5v7a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 14.5z' }))
}
export function PauseIcon({ size = 20, color }: IconProps) {
  const { p } = useTheme()
  return h(Svg, { width: size, height: size, viewBox: '0 0 20 20', fill: 'none', stroke: use(color, p.ink2), strokeWidth: 1.8, strokeLinecap: 'round' },
    h(Path, { d: 'M7 5v10M13 5v10' }))
}
export function PlayIcon({ size = 20, color }: IconProps) {
  const { p } = useTheme()
  return h(Svg, { width: size, height: size, viewBox: '0 0 20 20', fill: 'none', stroke: use(color, p.ink2), strokeWidth: 1.6, strokeLinejoin: 'round' },
    h(Path, { d: 'M6.5 4.6v10.8L15.2 10z' }))
}
export function SidebarIcon({ size = 20, color }: IconProps) {
  const { p } = useTheme()
  return h(Svg, { width: size, height: size, viewBox: '0 0 20 20', fill: 'none', stroke: use(color, p.ink2), strokeWidth: 1.6 },
    h(Rect, { x: 3, y: 4, width: 14, height: 12, rx: 2.5 }), h(Path, { d: 'M8 4v12' }))
}
export function SearchIcon({ size = 16, color }: IconProps) {
  const { p } = useTheme()
  return h(Svg, { width: size, height: size, viewBox: '0 0 20 20' },
    h(Circle, { cx: 8.5, cy: 8.5, r: 5.5, stroke: use(color, p.ink2), strokeWidth: 1.6, fill: 'none' }),
    h(Path, { d: 'M13 13l4 4', stroke: use(color, p.ink2), strokeWidth: 1.6, strokeLinecap: 'round' }))
}
export function PlusIcon({ size = 16, color }: IconProps) {
  const { p } = useTheme()
  return h(Svg, { width: size, height: size, viewBox: '0 0 20 20' },
    h(Path, { d: 'M10 4v12M4 10h12', stroke: use(color, p.ink2), strokeWidth: 1.6, strokeLinecap: 'round' }))
}
// Original stroke-only tray matching desktop inbox-summary.js (20 × 20 canvas, ui-standard §7).
export function InboxIcon({ size = 16, color }: IconProps) {
  const { p } = useTheme()
  const c = use(color, p.ink2)
  return h(Svg, { width: size, height: size, viewBox: '0 0 20 20', fill: 'none', stroke: c, strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' },
    h(Path, { d: 'M3.5 11.5L5.2 4.8A1.5 1.5 0 0 1 6.65 3.7h6.7a1.5 1.5 0 0 1 1.45 1.1l1.7 6.7' }),
    h(Path, { d: 'M3.5 11.5h3.6l1.1 2h3.6l1.1-2h3.6v3.3a1.5 1.5 0 0 1-1.5 1.5H5a1.5 1.5 0 0 1-1.5-1.5v-3.3z' }))
}
export function ArrowUpIcon({ size = 16, color }: IconProps) {
  const { p } = useTheme()
  return h(Svg, { width: size, height: size, viewBox: '0 0 20 20' },
    h(Path, { d: 'M10 16V4M5 9l5-5 5 5', stroke: use(color, p.accentInk), strokeWidth: 1.8, fill: 'none', strokeLinecap: 'round', strokeLinejoin: 'round' }))
}
export function ArrowDownIcon({ size = 16, color }: IconProps) {
  const { p } = useTheme()
  return h(Svg, { width: size, height: size, viewBox: '0 0 20 20' },
    h(Path, { d: 'M10 4v12M5 11l5 5 5-5', stroke: use(color, p.ink2), strokeWidth: 1.6, fill: 'none', strokeLinecap: 'round', strokeLinejoin: 'round' }))
}
export function GearIcon({ size = 20, color }: IconProps) {
  const { p } = useTheme()
  const c = use(color, p.ink2)
  return h(Svg, { width: size, height: size, viewBox: '0 0 20 20', fill: 'none', stroke: c, strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' },
    h(Path, { d: 'M10 7.4a2.6 2.6 0 1 1 0 5.2 2.6 2.6 0 0 1 0-5.2z' }),
    h(Path, { d: 'M7.85 4.4l.29-1.87a7.7 7.7 0 0 1 3.72 0l.29 1.87a6 6 0 0 1 1.63.94l1.76-.69a7.7 7.7 0 0 1 1.86 3.23l-1.47 1.18a6 6 0 0 1 0 1.88l1.47 1.18a7.7 7.7 0 0 1-1.86 3.23l-1.76-.69a6 6 0 0 1-1.63.94l-.29 1.87a7.7 7.7 0 0 1-3.72 0l-.29-1.87a6 6 0 0 1-1.63-.94l-1.76.69a7.7 7.7 0 0 1-1.86-3.23l1.47-1.18a6 6 0 0 1 0-1.88L2.6 7.88a7.7 7.7 0 0 1 1.86-3.23l1.76.69a6 6 0 0 1 1.63-.94z' }))
}
export function PeopleIcon({ size = 20, color }: IconProps) {
  const { p } = useTheme()
  const c = use(color, p.ink2)
  return h(Svg, { width: size, height: size, viewBox: '0 0 20 20', fill: 'none', stroke: c, strokeWidth: 1.5, strokeLinecap: 'round' },
    h(Circle, { cx: 7.5, cy: 7, r: 3 }),
    h(Path, { d: 'M2 16.5c.6-2.8 2.8-4.5 5.5-4.5s4.9 1.7 5.5 4.5' }),
    h(Path, { d: 'M13 4.3a3 3 0 0 1 0 5.4M15 12.4c1.6.6 2.6 2 3 4.1' }))
}
export function UnreadIcon({ size = 20, color }: IconProps) {
  const { p } = useTheme()
  const c = use(color, p.ink2)
  return h(Svg, { width: size, height: size, viewBox: '0 0 20 20', fill: 'none', stroke: c, strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' },
    h(Path, { d: 'M10 3.5a4.5 4.5 0 0 0-4.5 4.5v3L4 13.5h12L14.5 11V8' }),
    h(Path, { d: 'M8.3 16a1.8 1.8 0 0 0 3.4 0' }),
    h(Path, { d: 'M15.5 3.2a1.6 1.6 0 1 1 0 3.2 1.6 1.6 0 0 1 0-3.2z' }))
}
export function PinMarkIcon({ size = 12, color }: IconProps) {
  const { p } = useTheme()
  return h(Svg, { width: size, height: size, viewBox: '0 0 20 20', fill: use(color, p.ink3) },
    h(Path, { d: 'M8 2.5h4a.9.9 0 0 1 0 1.8h-.4v4.1c0 1.4 1.1 2.6 2.6 3.1l.7.3v1.5H5.1v-1.5l.7-.3c1.5-.5 2.6-1.7 2.6-3.1V4.3H8a.9.9 0 0 1 0-1.8z', transform: 'rotate(45 10 10)' }),
    h(Path, { d: 'M9.35 13.3h1.3v3.6L10 18l-.65-1.1z', transform: 'rotate(45 10 10)' }))
}
const MAIN_STAR = 'M10 2.4l2.29 5.04 5.51.63-4.09 3.74 1.11 5.42L10 14.5l-4.82 2.73 1.11-5.42L2.2 8.07l5.51-.63z'
// `outline`: an opaque color drawn as a rim that sets the star off from the avatar
// under it (ui-standard section 8; the desktop's stroke with paint-order stroke).
export function MainStarIcon({ size = 16, color, outline }: IconProps & { outline?: string }) {
  const { p } = useTheme()
  return h(Svg, { width: size, height: size, viewBox: '0 0 20 20' },
    outline ? h(Path, { d: MAIN_STAR, fill: outline, stroke: outline, strokeWidth: 2.6, strokeLinejoin: 'round' }) : null,
    h(Path, { d: MAIN_STAR, fill: use(color, p.star) }))
}
export function StopIcon({ size = 14, color }: IconProps) {
  const { p } = useTheme()
  return h(Svg, { width: size, height: size, viewBox: '0 0 20 20', fill: use(color, p.accentInk) },
    h(Rect, { x: 5, y: 5, width: 10, height: 10, rx: 2 }))
}
export function DotsIcon({ size = 20, color }: IconProps) {
  const { p } = useTheme()
  return h(Svg, { width: size, height: size, viewBox: '0 0 20 20', fill: 'none', stroke: use(color, p.ink2), strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' },
    h(Path, { d: 'M5 10h.01M10 10h.01M15 10h.01' }))
}
export function CheckIcon({ size = 15, color }: IconProps) {
  const { p } = useTheme()
  return h(Svg, { width: size, height: size, viewBox: '0 0 20 20', fill: 'none', stroke: use(color, p.accent), strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' },
    h(Path, { d: 'M4.5 10.5l3.5 3.5 7.5-8' }))
}

export function CloseIcon({ size = 18, color }: IconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke={color} strokeWidth={1.6} strokeLinecap="round">
      <Path d="M5 5l10 10M15 5L5 15" />
    </Svg>
  )
}

export function SideIcon({ size = 20, color }: IconProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke={color} strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round">
      <Path d="M17 11.5a6.5 6.5 0 0 1-6.5 6.5H4l2-2.6A6.5 6.5 0 1 1 17 11.5Z" />
      <Path d="M8.5 8.5 12 12M12 8.5 8.5 12" />
    </Svg>
  )
}

export function ImageIcon({ size = 18, color }: IconProps) {
  const { p } = useTheme()
  return (
    <Svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke={use(color, p.ink2)} strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round">
      <Path d="M4.5 3.5h11a1.5 1.5 0 0 1 1.5 1.5v10a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 15V5a1.5 1.5 0 0 1 1.5-1.5Z" />
      <Path d="M7.5 8a1 1 0 1 0 0-.01M3.5 14l4.2-4.2a1.2 1.2 0 0 1 1.7 0L13 13.4l1.6-1.6a1.2 1.2 0 0 1 1.7 0l.7.7" />
    </Svg>
  )
}

export function FileIcon({ size = 18, color }: IconProps) {
  const { p } = useTheme()
  return (
    <Svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke={use(color, p.ink2)} strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round">
      <Path d="M6 3h5.5L15.5 7v10a1.5 1.5 0 0 1-1.5 1.5H6A1.5 1.5 0 0 1 4.5 17V4.5A1.5 1.5 0 0 1 6 3Z" />
      <Path d="M11.5 3v4h4" />
    </Svg>
  )
}

export function MoMoMark({ size = 24, color }: IconProps) {
  const { p } = useTheme()
  const ink = color ?? p.accent
  return h(Svg, { width: size, height: size, viewBox: MOMO_MARK_VIEWBOX },
    h(Path, { d: MOMO_MARK_PATH, fill: 'none', stroke: ink, strokeWidth: MOMO_MARK_STROKE_WIDTH, strokeLinecap: 'round', strokeLinejoin: 'round' }),
    ...MOMO_MARK_EYES.map(eye => h(Circle, { key: eye.cx, ...eye, fill: ink })))
}

const GITHUB_D = 'M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z'

export function GoogleIcon({ size = 16 }: { size?: number }) {
  return h(Svg, { width: size, height: size, viewBox: '0 0 18 18', fill: 'none' },
    h(Path, { d: 'M17.64 9.205c0-.639-.057-1.252-.164-1.841H9v3.481h4.844a4.14 4.14 0 0 1-1.796 2.716v2.259h2.908c1.702-1.567 2.684-3.875 2.684-6.615z', fill: '#4285F4' }),
    h(Path, { d: 'M9 18c2.43 0 4.467-.806 5.956-2.18l-2.908-2.259c-.806.54-1.837.86-3.048.86-2.344 0-4.328-1.584-5.036-3.711H.957v2.332A8.997 8.997 0 0 0 9 18z', fill: '#34A853' }),
    h(Path, { d: 'M3.964 10.71A5.41 5.41 0 0 1 3.682 9c0-.593.102-1.17.282-1.71V4.958H.957A8.996 8.996 0 0 0 0 9c0 1.452.348 2.827.957 4.042l3.007-2.332z', fill: '#FBBC05' }),
    h(Path, { d: 'M9 3.58c1.321 0 2.508.454 3.44 1.345l2.582-2.58C13.463.891 11.426 0 9 0A8.997 8.997 0 0 0 .957 4.958L3.964 7.29C4.672 5.163 6.656 3.58 9 3.58z', fill: '#EA4335' }))
}

export function GitHubIcon({ size = 16, color }: IconProps) {
  const { p } = useTheme()
  return h(Svg, { width: size, height: size, viewBox: '0 0 16 16', fill: use(color, p.ink) },
    h(Path, { d: GITHUB_D }))
}

export function ZhihuIcon({ size = 16, color }: IconProps) {
  const { dark } = useTheme()
  return h(Svg, { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: use(color, dark ? '#5b9cff' : '#0066FF'), strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' },
    h(Path, { d: 'M3.5 2.5 2.4 6M2.8 4.6h4.4M2 8.2h5.4M5 4.6c-.1 3.6-1 6.3-3 8.5M5.2 9.3l2.2 2.4M9.2 4.2h4.4v7.6H9.2z' }))
}

export function CloudProviderIcon({ provider, size = 16, color }: { provider: string; size?: number; color?: string }) {
  if (provider === 'google') return h(GoogleIcon, { size })
  if (provider === 'github') return h(GitHubIcon, { size, color })
  if (provider === 'zhihu') return h(ZhihuIcon, { size, color })
  return null
}
