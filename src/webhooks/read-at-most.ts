/** Read a body, and stop as soon as it passes the limit. Null when it does, so nothing larger is ever held. */
export async function readAtMost(source: Request | Response, maxBytes: number): Promise<Uint8Array | null> {
  if (Number(source.headers.get('content-length')) > maxBytes) {
    await source.body?.cancel()
    return null
  }
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = source.body?.getReader()
  for (let part = await reader?.read(); part && !part.done; part = await reader?.read()) {
    size += part.value.byteLength
    if (size > maxBytes) {
      await reader?.cancel()
      return null
    }
    chunks.push(part.value)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}
