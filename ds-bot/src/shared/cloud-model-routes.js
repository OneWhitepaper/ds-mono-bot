export const cloudSource = model => model?.source === 'momo-cloud'
export const modelIdOf = model => model.cloudCatalogId ?? model.id ?? model.ref.slice(model.ref.indexOf('/') + 1)
export const cloudEfforts = model => !model.needsKey && (Boolean(model.reasoningKey) || (model.reasoning?.efforts?.length ?? 0) > 0)

export function adjustableCloudRoute(routes, preferredRef) {
  const capable = routes.filter(cloudEfforts)
  return capable.find(model => model.ref === preferredRef) ?? capable[0]
}

export function adjustableCloudAlternative(model, routes, preferredRef) {
  if (!cloudSource(model) || model.cloudCatalogId || cloudEfforts(model)) return undefined
  const id = modelIdOf(model)
  return adjustableCloudRoute(routes.filter(route => cloudSource(route) && !route.pickerHidden && modelIdOf(route) === id), preferredRef)
}
