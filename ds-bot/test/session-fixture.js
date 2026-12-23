import { Context } from '@deepseek-ai/cordis'
import { createUnpublishedSession, MemorySessionDataService, replaySessionFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'

export async function mountTestSystemPrompt(ctx) {
  await ctx.plugin(MemorySessionDataService).await()
  await ctx.plugin(SessionProjectionRegistry).await()
  await ctx.plugin(SystemPrompt, {}).await()
}

async function withMemorySessionData(make) {
  const ctx = new Context()
  try {
    await ctx.plugin(MemorySessionDataService)
    return await make(ctx)
  } finally {
    await ctx.fiber.dispose()
  }
}

export function createTestSession(id, options) {
  return withMemorySessionData(ctx => createUnpublishedSession(ctx, { ...options, id: SessionId(id) }))
}

export function replayTestSession(session, events) {
  return withMemorySessionData(ctx => replaySessionFixture(ctx, {
    id: session.id,
    header: session.header,
    events,
    inheritedEventCount: session.inheritedEventCount,
    eventState: 'shared-frozen',
  }))
}
