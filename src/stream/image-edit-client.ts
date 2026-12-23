// Image-edit client. Sibling of image-client.ts, which runs the request
// through the SDK; what differs is the body. The node's edits surface speaks
// multipart/form-data, so the payload is serialized to raw bytes here and its
// media type handed to the SDK, which reads the edit's model, n and stream
// from it to size the reserve. The envelope strips the outer Content-Type, so
// the node re-sniffs the boundary from the first line of the opened body (see
// node/internal/server/handlers.go::parseImageEditMultipart).
//
// A multipart body has no `provider` object, so an edit can't be pinned to
// the node the listener chose: the SDK picks one by the same selection policy,
// and onReserved reports which.

import { ZsServerError } from './error-catalog.ts'
import { runImageRequest, type GeneratedImage, type ImageRequestCommon } from './image-client.ts'
import { base64Decode } from '../lib/encoding.ts'
import type { ImageMime } from '../state/conversation/response-item.ts'

export interface RunImageEditOptions extends ImageRequestCommon {
  // Seed image to edit, as the canonical 'data:<mime>;base64,<b64>' form
  // stored on an ImageItem. Decoded to raw bytes for the multipart `image`
  // part. `seedMime` selects the part's Content-Type and filename extension.
  seedDataUrl: string
  seedMime: ImageMime
  /**
   * The chat used connectors, so the seed can show what they returned. Holds
   * the edit to the nodes connector content may go to, when the user has set
   * connectors to attested nodes only (connectors/image-edit-gate.ts).
   */
  connectorTainted: boolean
}

export interface RunImageEditResult {
  images: GeneratedImage[]
}

export async function runImageEdit(opts: RunImageEditOptions): Promise<RunImageEditResult> {
  const { bytes: imageBytes } = decodeDataUrl(opts.seedDataUrl)
  const { body, contentType } = buildMultipart({
    image: {
      bytes: imageBytes,
      filename: filenameForMime(opts.seedMime),
      contentType: opts.seedMime,
    },
    fields: [
      { name: 'model', value: opts.model },
      { name: 'prompt', value: opts.prompt },
      { name: 'n', value: '1' },
      // Ask the node to stream progress + preview frames (OpenAI-compatible
      // form field). A node without image streaming ignores it and buffers.
      { name: 'stream', value: 'true' },
    ],
  })

  // Not caught: an edit whose rule can't be evaluated must not go out.
  const gate =
    import.meta.env.VITE_ZS_CONNECTORS === '1' && opts.connectorTainted
      ? (await import('../connectors/image-edit-gate.ts')).connectorImageEditGate()
      : null
  try {
    const images = await runImageRequest(opts, {
      endpoint: '/v1/images/edits',
      body,
      // The SDK parses the edit's fields with it; the node sniffs the boundary.
      contentType,
      label: 'image edit',
      ...(gate ? { admitNode: gate.admitNode } : {}),
    })
    return { images }
  } catch (err) {
    // The SDK's word for "every node was refused", which would read as the
    // model being unavailable: say what refused them instead. Read off the
    // SDK's error, since fromZsError renames the code.
    const refusal =
      err instanceof ZsServerError && err.zs?.code === 'no_tee_capacity' ? gate?.refusal() : null
    throw refusal ?? err
  }
}

// Decode a 'data:<mime>;base64,<b64>' URL into raw bytes + its declared MIME.
// Mirrors ui/'s attachmentToBlob decode step.
function decodeDataUrl(dataUrl: string): { bytes: Uint8Array; mime: string } {
  const m = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/i.exec(dataUrl)
  if (!m) throw new Error('seed image is not a data URL')
  const mime = m[1] || 'application/octet-stream'
  const isBase64 = !!m[2]
  if (!isBase64) throw new Error('seed image data URL is not base64-encoded')
  const bytes = base64Decode(m[3])
  return { bytes, mime }
}

function filenameForMime(mime: ImageMime): string {
  switch (mime) {
    case 'image/jpeg':
      return 'image.jpg'
    case 'image/webp':
      return 'image.webp'
    case 'image/gif':
      return 'image.gif'
    default:
      return 'image.png'
  }
}

// Assemble a multipart/form-data body as raw bytes with a generated boundary.
// Done by hand (not via `new Response(FormData)`) so the byte layout is
// deterministic and testable under jsdom. The first line is `--<boundary>`,
// which is the only anchor the node has after the envelope strips the
// Content-Type header. Returns the bytes plus the matching Content-Type.
function buildMultipart(parts: {
  image: { bytes: Uint8Array; filename: string; contentType: string }
  fields: Array<{ name: string; value: string }>
}): { body: Uint8Array<ArrayBuffer>; contentType: string } {
  const boundary = `----zs${randomBoundaryToken()}`
  const enc = new TextEncoder()
  const chunks: Uint8Array[] = []
  const pushText = (s: string) => chunks.push(enc.encode(s))

  // Image part first — its bytes are the first content the node walks.
  pushText(`--${boundary}\r\n`)
  pushText(`Content-Disposition: form-data; name="image"; filename="${parts.image.filename}"\r\n`)
  pushText(`Content-Type: ${parts.image.contentType}\r\n\r\n`)
  chunks.push(parts.image.bytes)
  pushText('\r\n')

  for (const f of parts.fields) {
    pushText(`--${boundary}\r\n`)
    pushText(`Content-Disposition: form-data; name="${f.name}"\r\n\r\n`)
    pushText(`${f.value}\r\n`)
  }
  pushText(`--${boundary}--\r\n`)

  let total = 0
  for (const c of chunks) total += c.byteLength
  const body = new Uint8Array(total)
  let off = 0
  for (const c of chunks) {
    body.set(c, off)
    off += c.byteLength
  }
  return { body, contentType: `multipart/form-data; boundary=${boundary}` }
}

function randomBoundaryToken(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  let out = ''
  for (const b of bytes) out += b.toString(16).padStart(2, '0')
  return out
}
