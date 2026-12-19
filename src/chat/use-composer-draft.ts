import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent } from 'react'
import { extractTextContent } from '../state/conversation/response-item'
import type { ChatMessage } from '../state/conversation/slice'
import {
  ATTACHMENT_MAX_BYTES,
  documentMimeFor,
  imageMimeFor,
  isLargeDocument,
  readAsDataUrl,
  type PendingAttachment,
} from './attachments'
import { useSelectedModel } from '../operators/catalog'
import { FOCUS_COMPOSER_EVENT } from './composer-focus-signal'
import { extractDocumentText } from './extract-document'
import { usePromptHistory } from './use-prompt-history'

export interface UseComposerDraftParams {
  messages: ChatMessage[]
  conversationId: string | undefined
  emptyState: boolean
}

/**
 * Composer draft state: the text draft, staged image attachments (paste
 * + file-picker intake with size/MIME validation), the prompt-history
 * arrow-key cycle, and the focus-signal / empty-state autofocus wiring.
 */
export function useComposerDraft({ messages, conversationId, emptyState }: UseComposerDraftParams) {
  const [draft, setDraft] = useState('')
  const [pendingAttachments, setPendingAttachments] = useState<PendingAttachment[]>([])
  const [attachmentError, setAttachmentError] = useState<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const composerRef = useRef<HTMLTextAreaElement | null>(null)

  // Active model's context window drives the document soft-warn threshold.
  // Held in a ref kept fresh each render so the empty-dep `acceptAttachment`
  // callback below reads the latest window at extraction-complete time without
  // changing its identity. Null when the operator hasn't advertised a window.
  const contextWindow = useSelectedModel().modelInfo?.contextWindow ?? null
  const contextWindowRef = useRef(contextWindow)
  contextWindowRef.current = contextWindow

  const userPrompts = useMemo(
    () =>
      messages
        .filter((m) => m.role === 'user')
        .map((m) => extractTextContent(m.items))
        .filter((t) => t.length > 0),
    [messages],
  )

  const { handleArrowKey, resetCycle: resetPromptHistory } = usePromptHistory({
    userPrompts,
    draft,
    setDraft,
    textareaRef: composerRef,
    resetKey: conversationId ?? null,
  })

  // Subscribe to the explicit "focus the composer" signal dispatched by
  // the sidebar New Chat button and the Cmd/Ctrl+Shift+O hotkey. These
  // navigate from an already-mounted surface, so the signal is how they
  // reach the (possibly remounted) composer. See
  // src/chat/composer-focus-signal.ts.
  useEffect(() => {
    const handler = () => composerRef.current?.focus()
    window.addEventListener(FOCUS_COMPOSER_EVENT, handler)
    return () => window.removeEventListener(FOCUS_COMPOSER_EVENT, handler)
  }, [])
  // Auto-focus the composer when the empty-state (new-chat) seat mounts,
  // so the user can start typing immediately. This covers the entry
  // points the FOCUS_COMPOSER_EVENT misses — a page reload or a
  // post-session-unlock remount lands directly on /chat/new without any
  // button/hotkey dispatching the signal, leaving the composer
  // unfocused. Gated on `emptyState` so the populated /chat/$id seat
  // never steals focus on navigation.
  useEffect(() => {
    if (!emptyState) return
    composerRef.current?.focus()
  }, [emptyState])

  useEffect(() => {
    if (attachmentError === null) return
    const t = setTimeout(() => setAttachmentError(null), 4000)
    return () => clearTimeout(t)
  }, [attachmentError])

  const acceptAttachment = useCallback(async (file: File) => {
    if (file.size > ATTACHMENT_MAX_BYTES) {
      const mb = (file.size / (1024 * 1024)).toFixed(1)
      setAttachmentError(`File too large (${mb} MB) — the limit is 20 MB.`)
      return
    }
    // Image path (paste + file picker) — store the base64 dataUrl. `imageMime`
    // is a narrowed const so it survives the `await` below (an await would
    // otherwise widen it back). imageMimeFor falls back to the extension when
    // the browser declared no usable type (Android SAF).
    const imageMime = imageMimeFor(file)
    if (imageMime !== null) {
      let dataUrl: string
      try {
        dataUrl = await readAsDataUrl(file)
      } catch (err) {
        setAttachmentError(`Failed to read image: ${String(err)}`)
        return
      }
      setAttachmentError(null)
      setPendingAttachments((p) => [
        ...p,
        { kind: 'image', id: crypto.randomUUID(), mime: imageMime, dataUrl, bytes: file.size },
      ])
      return
    }
    // Document path: stage an `extracting` chip, extract text client-side, then
    // flip the chip to `ready` (with text) or `error`. The chip carries no
    // original bytes — only the extracted text rides the wire.
    const docMime = documentMimeFor(file)
    if (docMime) {
      const id = crypto.randomUUID()
      const name = file.name || 'document'
      setAttachmentError(null)
      setPendingAttachments((p) => [
        ...p,
        { kind: 'document', id, name, mime: docMime, bytes: file.size, status: 'extracting' },
      ])
      try {
        const text = await extractDocumentText(file, docMime)
        if (text.length === 0) {
          throw new Error('no extractable text (a scanned PDF or empty file?)')
        }
        setPendingAttachments((p) =>
          p.map((a) =>
            a.id === id
              ? {
                  ...a,
                  status: 'ready',
                  text,
                  large: isLargeDocument(text.length, contextWindowRef.current),
                }
              : a,
          ),
        )
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        setPendingAttachments((p) =>
          p.map((a) => (a.id === id ? { ...a, status: 'error', error: message } : a)),
        )
        setAttachmentError(`Failed to read ${name}: ${message}`)
      }
      return
    }
    setAttachmentError(
      `Unsupported file type (${file.type || 'unknown'}). Supported: images, PDF, Word, Excel, Markdown, TXT, CSV, HTML.`,
    )
  }, [])
  const clearAttachmentError = useCallback(() => setAttachmentError(null), [])

  const onPaste = useCallback(
    async (e: ClipboardEvent<HTMLTextAreaElement>) => {
      const items = e.clipboardData?.items
      if (!items || items.length === 0) return
      // Only intercept `kind === 'file'` items — copied prose arrives as
      // `kind === 'string'` (text/plain, text/html) and must fall through to
      // the default textarea paste. Resolve each file to a `File` first so the
      // document check can use `documentMimeFor`, which falls back to the
      // extension (browsers report `.md`/`.docx` blobs with unreliable MIME).
      const blobs: File[] = []
      for (let i = 0; i < items.length; i++) {
        const it = items[i]
        if (it.kind !== 'file') continue
        const blob = it.getAsFile()
        if (!blob) continue
        // Images (current behavior) + any supported document type.
        if (blob.type.startsWith('image/') || documentMimeFor(blob)) {
          blobs.push(blob)
        }
      }
      if (blobs.length === 0) return
      e.preventDefault()
      for (const blob of blobs) await acceptAttachment(blob)
    },
    [acceptAttachment],
  )

  const trimmedDraft = draft.trim()

  return {
    draft,
    setDraft,
    trimmedDraft,
    pendingAttachments,
    setPendingAttachments,
    attachmentError,
    clearAttachmentError,
    fileInputRef,
    composerRef,
    acceptAttachment,
    onPaste,
    handleArrowKey,
    resetPromptHistory,
  }
}
