import { getDocumentAsync } from 'expo-document-picker'
import { File as LocalFile, Paths } from 'expo-file-system'
import { readDocument } from './document-attachments.ts'

function webBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result !== 'string' || !reader.result.includes(',')) reject(new Error('This file could not be read.'))
      else resolve(reader.result.slice(reader.result.indexOf(',') + 1))
    }
    reader.onerror = () => reject(new Error('This file could not be read.'))
    reader.readAsDataURL(file)
  })
}

export async function pickDocument() {
  const result = await getDocumentAsync({ type: '*/*', copyToCacheDirectory: true, base64: false })
  if (result.canceled) return undefined
  const asset = result.assets[0]
  if (asset === undefined) return undefined
  const webFile = asset.file
  if (webFile !== undefined) {
    try { return await readDocument(asset.name, webFile.size, () => webBase64(webFile)) }
    finally { URL.revokeObjectURL(asset.uri) }
  }

  const file = new LocalFile(asset.uri)
  try {
    return await readDocument(asset.name, file.size ?? asset.size, () => file.base64())
  } finally {
    const cache = `${Paths.cache.uri.replace(/\/$/u, '')}/`
    if (file.uri.startsWith(`${cache}DocumentPicker/`)) {
      try { file.delete() } catch { /* The OS can already have evicted the cached copy. */ }
    }
  }
}
