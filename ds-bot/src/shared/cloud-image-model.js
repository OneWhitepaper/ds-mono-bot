export function cloudImageModel(catalog, selection) {
  if (selection?.source !== 'cloud' || catalog?.status !== 'ready') return undefined
  const models = catalog.models ?? []
  if (catalog.catalogVersion !== 2) {
    return selection.catalogId === true ? undefined : models.find(model => model.id === selection.model)
  }
  if (selection.catalogId === true) return models.find(model => model.id === selection.model)
  const compatible = models.filter(model => model.legacy === true && model.model === selection.model)
  return compatible.length === 1 ? compatible[0] : undefined
}

export const sameImageSelection = (left, right) => left?.source === right?.source && left?.model === right?.model
  && (left?.catalogId === true) === (right?.catalogId === true)
