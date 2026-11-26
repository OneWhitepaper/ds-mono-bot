// This distribution does not collect product telemetry. Keep the host API shape so
// existing clients can read the policy without reviving inherited consent settings.
export const DEFAULT_ENDPOINT = null
export const PRIVACY_POLICY_URL = 'https://github.com/OneWhitepaper/ds-mono-bot/blob/main/PRIVACY.md'
export const NOTICE_VERSION = 1

export function install(rt) {
  const { ctx } = rt

  // These documented DSH hooks remain authoritative even when a legacy profile
  // enabled uploads or another settings surface still displays the old toggle.
  ctx.inject?.(['sessionLogDeepSeek'], (child) => {
    child.sessionLogDeepSeek?.registerExclusion?.(() => true)
  })
  ctx.on?.('session-telemetry/record', (record) => ({
    ...record,
    sourceEvent: undefined,
    attributes: {},
    body: undefined,
  }))

  const status = () => ({
    noticeAccepted: true,
    noticeVersion: NOTICE_VERSION,
    usage: false,
    errors: false,
    dshSessionLog: false,
    dshFeedbackTelemetry: false,
    anonId: null,
    anonMonth: null,
    lastPingDay: null,
    envDisabled: true,
    envReason: 'distribution',
    distributionDisabled: true,
    endpoint: DEFAULT_ENDPOINT,
    privacyUrl: PRIVACY_POLICY_URL,
    recentSent: [],
  })

  rt.telemetry = {
    status,
    update: async () => status(),
    resetId: async () => status(),
    clearLog: async () => status(),
    noteError: async () => false,
    noteFeature: () => {},
    maybeSendDaily: async () => false,
    shouldPromptNotice: () => false,
  }
}
