// MoMo routes share the same local-only and read-only checks as the core channel.
export function momoRoutes(rt, ch) {
  const routes = {
    'bot-conversation-create': {
      handler: async ({ body }) => {
        await rt.load()
        return { conversation: await rt.createConversation(body) }
      },
    },
    'bot-conversation-status': {
      readOnly: true,
      handler: async ({ body, signal }) => {
        return await rt.conversationStatus(body, signal)
      },
    },
    'bot-conversation-update': {
      handler: async ({ body }) => {
        await rt.load()
        return { conversation: await rt.updateConversation(body) }
      },
    },
    'conversation-search': {
      readOnly: true,
      handler: async ({ body, meta, remote, signal }) => {
        await rt.load()
        return await rt.searchConversations(body, { signal, includeAgents: !remote && meta?.localUI === true && body.includeAgents === true })
      },
    },
    'conversation-read': {
      readOnly: true,
      handler: async ({ body, meta, remote }) => {
        await rt.load()
        return await rt.readConversation(body, { includeAgents: !remote && meta?.localUI === true && body.includeAgents === true })
      },
    },
    'inbox-read': {
      handler: async ({ body }) => {
        return await rt.inboxRead(body)
      },
    },
    'inbox-unread': {
      handler: async ({ body }) => {
        return await rt.inboxUnread(body)
      },
    },
    'session-side-create': {
      handler: async ({ body, signal }) => {
        await rt.load()
        return await rt.createAgentSideSession(body.sessionId, signal)
      },
    },
    'session-side-list': {
      readOnly: true,
      handler: async ({ body, signal }) => {
        await rt.load()
        return await rt.listAgentSideSessions(body.sessionId, signal)
      },
    },
    'agent-session-pin': {
      handler: async ({ body, remote }) => {
        if (remote) throw ch.fail('Session pinning is available on the computer', 'bot/refused')
        await rt.load()
        return await rt.setAgentSessionPinned(body.sessionId, body.pinned)
      },
    },
    'agent-session-unread': {
      handler: async ({ body, signal, remote }) => {
        if (remote) throw ch.fail('Session reading state is available on the computer', 'bot/refused')
        await rt.load()
        return await rt.setAgentSessionUnread(body.sessionId, body.unread, body, signal)
      },
    },
    'agent-message-edit': {
      handler: async ({ body, meta, remote }) => {
        if (remote || meta?.localUI !== true) throw ch.fail('Message editing is available on the computer', 'bot/refused')
        await rt.load()
        return await rt.editAgentMessage(body.sessionId, {
          executionId: body.executionId, seq: body.seq, text: body.text, requestId: body.requestId,
        })
      },
    },
  }
  for (const endpoint of ['conversation-memory-view', 'conversation-memory-save', 'conversation-memory-delete']) {
    routes[endpoint] = {
      readOnly: endpoint === 'conversation-memory-view',
      handler: async ({ body }) => {
        await rt.load()
        return await rt.conversationMemoryEndpoint(endpoint, body)
      },
    }
  }
  for (const endpoint of ['session-subagent-controls', 'session-subagent-model', 'session-subagent-stop']) {
    routes[endpoint] = {
      readOnly: endpoint === 'session-subagent-controls',
      handler: async ({ body, signal }) => {
        await rt.load()
        return await rt.subagentEndpoint(endpoint, body, signal)
      },
    }
  }
  for (const endpoint of ['schedule-check-create', 'schedule-check-edit', 'schedule-check-test', 'schedule-check-run']) {
    routes[endpoint] = {
      handler: async ({ body, meta, signal, remote }) => {
        await rt.load()
        return await rt.scheduleEndpoint(endpoint, body, { remote, localUI: meta?.localUI === true, signal })
      },
    }
  }
  for (const endpoint of ['watch-list', 'watch-save', 'watch-delete', 'watch-toggle', 'watch-check', 'watch-replay', 'watch-bot-access', 'watch-import', 'watch-events-list', 'watch-events-read']) {
    routes[endpoint] = {
      readOnly: ['watch-list', 'watch-events-list', 'watch-events-read'].includes(endpoint),
      handler: async ({ body, meta, remote }) => {
        if (remote || meta?.localUI !== true) throw ch.fail('Watch settings are available on this computer only.', 'bot/refused')
        await rt.load()
        return await rt.watchEndpoint(endpoint.startsWith('watch-events-') ? endpoint.slice('watch-'.length) : endpoint, body)
      },
    }
  }
  for (const endpoint of ['local-agent-executable-set', 'local-agent-test', 'local-agent-device-login']) {
    routes[endpoint] = {
      handler: async ({ body, meta, signal, remote }) => {
        if (remote || meta?.localUI !== true) throw ch.fail('Local Agent settings are available on locally authenticated pages only.', 'bot/refused')
        await rt.load()
        return await rt.localAgentsEndpoint(endpoint, body, signal)
      },
    }
  }
  return routes
}
