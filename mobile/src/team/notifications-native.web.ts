import type * as NativeNotifications from './notifications-native.ts'

export type BackgroundMode = 'off' | 'periodic' | 'instant'

export interface UnifiedPushDistributor {
  packageName: string
  label: string
}

export interface BackgroundStatus {
  notificationsEnabled: boolean
  ignoringBattery: boolean
  serviceRunning: boolean
  jobScheduled: boolean
  mode: BackgroundMode
  unifiedPushDistributors: UnifiedPushDistributor[]
  unifiedPushDistributor: string | null
  unifiedPushEndpoint: string | null
  unifiedPushError: string | null
  unifiedPushDisabled?: boolean
}

export interface NativeNoticePayload {
  tag: string
  title: string
  body: string
  channel: 'needs_you' | 'replies'
  targetKind: 'bot' | 'room' | 'needs'
  targetId: string
  hostId: string
  silent?: boolean
}

export interface UnifiedPushEvent {
  type: 'endpoint' | 'unregistered' | 'failed'
  endpoint?: string
  error?: string
}

export type IosNotificationPermission = 'granted' | 'denied' | 'undetermined'

export const isAndroidNotificationsAvailable = () => false
export const isIosNotificationsAvailable = () => false
export const ensureNotificationChannels = async () => {}
export const refreshNotificationChannels: typeof NativeNotifications.refreshNotificationChannels = async () => {}
export const areSystemNotificationsEnabled = async () => false
export const setNativeUiState: typeof NativeNotifications.setNativeUiState = async () => {}
export const postNativeNotification: typeof NativeNotifications.postNativeNotification = async () => false
export const cancelNotificationTag: typeof NativeNotifications.cancelNotificationTag = async () => {}
export const openNotificationChannelSettings: typeof NativeNotifications.openNotificationChannelSettings = async () => {}
export const requestIgnoreBatteryOptimizations = async () => {}
export const setBackgroundDeliveryConfig = async () => ({ serviceStarted: false, jobScheduled: false })
export const updateBackgroundStatusText = async () => {}
export const registerUnifiedPush = async () => {}
export const unregisterUnifiedPush = async () => {}
export const getBackgroundStatus = async (): Promise<BackgroundStatus | null> => null
export const onUnifiedPushEvent: typeof NativeNotifications.onUnifiedPushEvent = () => () => {}
export const onStopKeepalive: typeof NativeNotifications.onStopKeepalive = () => () => {}
export const getIosNotificationPermission = async (): Promise<IosNotificationPermission | null> => null
export const requestIosNotificationPermission = async () => false
export const postIosLocalNotification: typeof NativeNotifications.postIosLocalNotification = async () => false
export const cancelIosLocalNotifications: typeof NativeNotifications.cancelIosLocalNotifications = async () => {}
export const clearIosBadge = async () => {}
