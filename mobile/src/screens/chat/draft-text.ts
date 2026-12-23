const drafts = new Map<string, { text: string }>()
const subscribers = new Set<() => void>()

export function draftTextOf(chatKey: string): string {
  return drafts.get(chatKey)?.text ?? ''
}

export function subscribeDraftText(listener: () => void): () => void {
  subscribers.add(listener)
  return () => { subscribers.delete(listener) }
}

export function draftRevision(chatKey: string): object | undefined {
  return drafts.get(chatKey)
}

export function keepDraftText(chatKey: string, text: string): void {
  if (text === '') drafts.delete(chatKey)
  else drafts.set(chatKey, { text })
  for (const listener of subscribers) listener()
}
