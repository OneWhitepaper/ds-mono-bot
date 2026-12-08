// The published catalog can change between reading the preference and selecting the model.
export async function personalModelEffort(rt, ref, scope) {
  const effort = rt.momoModelPreferences?.(ref)?.effort
  if (effort === undefined) return undefined
  return rt.resolveEffort(ref, effort, scope).catch(() => undefined)
}
