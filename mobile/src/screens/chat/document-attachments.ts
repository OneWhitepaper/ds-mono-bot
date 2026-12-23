import { MAX_SECURE_MESSAGE_BYTES } from '../../../../link/src/frames.ts'

// The file is base64 encoded inside one RPC, with room for the request envelope.
export const MAX_DOCUMENT_BYTES = Math.min(3_000_000, Math.floor((MAX_SECURE_MESSAGE_BYTES - 16_384) / 4) * 3)
export const MAX_DOCUMENTS = 20
const MAX_STAGED_BYTES = 64 * 1024 * 1024

export interface DocumentAttachment { name: string; bytes: number; data: string }

function decodedBytes(data: string) {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
  return Math.floor(data.length * 3 / 4) - padding
}

export async function readDocument(name: string, size: number | undefined, readBase64: () => Promise<string>): Promise<DocumentAttachment> {
  if (size !== undefined && size > MAX_DOCUMENT_BYTES) throw new Error('Choose a file no larger than 3 MB.')
  const data = await readBase64()
  const bytes = decodedBytes(data)
  if (bytes > MAX_DOCUMENT_BYTES) throw new Error('Choose a file no larger than 3 MB.')
  return { name, bytes, data }
}

export function documentsFit(documents: readonly DocumentAttachment[], photos: readonly { data: string }[]) {
  // The host stores photos as base64 and files as decoded bytes.
  const total = documents.reduce((size, document) => size + document.bytes, 0)
    + photos.reduce((size, photo) => size + photo.data.length, 0)
  return total <= MAX_STAGED_BYTES
}

export async function stageDocuments(call: (endpoint: string, payload: unknown) => Promise<unknown>, documents: readonly DocumentAttachment[]) {
  const files: string[] = []
  for (const document of documents) {
    const response = await call('stage-file', { name: document.name, data: document.data }) as { id?: string } | undefined
    if (typeof response?.id !== 'string' || response.id === '') throw new Error('The computer did not accept this file.')
    files.push(response.id)
  }
  return files
}
