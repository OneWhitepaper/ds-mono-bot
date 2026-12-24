import type { LiveActivityPayload, LiveActivityStatus } from './live-activity.ts'

export const isNativeLiveActivityAvailable = () => false
export const updateNativeLiveActivity: (payload: LiveActivityPayload) => Promise<boolean> = async () => false
export const getNativeLiveActivityStatus: (fresh?: boolean) => Promise<LiveActivityStatus | null> = async () => ({
  platform: 'web',
  supported: false,
  allowed: false,
  backend: 'none',
  vendor: 'web',
  canOpenSettings: false,
})
export const openNativeLiveActivitySettings = async () => false
export const clearNativeLiveActivity = async () => false
