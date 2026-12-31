import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { getDocumentById, markDocumentFailed, markDocumentReady } from '../models/document'
import type { Document } from '../models/schema'
import { getObjectStore, type ObjectStore } from '../object-store'

const require = createRequire(import.meta.url)
const pdfjsRoot = dirname(require.resolve('pdfjs-dist/package.json'))

/** Hard caps so a crafted PDF cannot pin the worker. */
export const PDF_MAX_PAGES = 50
export const PDF_PARSE_TIMEOUT_MS = 15_000
export const PDF_MAX_TEXT_CHARS = 500_000

export type ParsePdfFn = (
  content: Buffer | Uint8Array,
) => Promise<{ pages: { text: string }[] }>

export type ParseDocumentDeps = {
  objectStore?: ObjectStore
  parsePdf?: ParsePdfFn
}

/** Job args — registered on the stupid bus as `parse_document`. */
export type ParseDocumentArgs = {
  documentId: string
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`))
    }, ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

/** Extract text with pdf.js. Rendering stays off; only `getTextContent` runs. */
export const parsePdf: ParsePdfFn = async (content) => {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  // pdf.js rejects Node Buffer; copy into a plain Uint8Array.
  const data = Uint8Array.from(content)
  const loading = pdfjs.getDocument({
    data,
    disableFontFace: true,
    useSystemFonts: false,
    verbosity: 0,
    isOffscreenCanvasSupported: false,
    stopAtErrors: true,
    cMapUrl: `${join(pdfjsRoot, 'cmaps')}/`,
    cMapPacked: true,
    standardFontDataUrl: `${join(pdfjsRoot, 'standard_fonts')}/`,
  })

  const doc = await withTimeout(loading.promise, PDF_PARSE_TIMEOUT_MS, 'PDF load')
  try {
    if (doc.numPages > PDF_MAX_PAGES) {
      throw new Error(`PDF exceeds ${PDF_MAX_PAGES} pages`)
    }
    const pages: { text: string }[] = []
    let chars = 0
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await withTimeout(doc.getPage(i), PDF_PARSE_TIMEOUT_MS, 'PDF page')
      const textContent = await withTimeout(
        page.getTextContent(),
        PDF_PARSE_TIMEOUT_MS,
        'PDF text',
      )
      const text = textContent.items
        .map((item) => ('str' in item ? item.str : ''))
        .join('')
      chars += text.length
      if (chars > PDF_MAX_TEXT_CHARS) {
        throw new Error(`PDF text exceeds ${PDF_MAX_TEXT_CHARS} characters`)
      }
      pages.push({ text })
    }
    return { pages }
  } finally {
    await loading.destroy()
  }
}

async function extractText(doc: Document, deps: ParseDocumentDeps): Promise<string> {
  const store = deps.objectStore ?? getObjectStore()
  const contentType = doc.contentType.toLowerCase()

  if (
    contentType === 'text/plain' ||
    contentType === 'text/markdown' ||
    contentType === 'text/x-markdown'
  ) {
    return store.getObjectText(doc.key)
  }

  if (contentType === 'application/pdf') {
    const bytes = await store.getObjectBytes(doc.key)
    const parse = deps.parsePdf ?? parsePdf
    const result = await parse(Buffer.from(bytes))
    return result.pages.map((p) => p.text).join('\n').trim()
  }

  throw new Error(`Unsupported content type for parse: ${doc.contentType}`)
}

/** Pull text from object store into documents.extractedText (ready | failed). */
export async function parseDocument(
  args: ParseDocumentArgs,
  deps: ParseDocumentDeps = {},
) {
  const doc = await getDocumentById(args.documentId)
  if (!doc) throw new Error(`Document not found: ${args.documentId}`)

  try {
    const text = await extractText(doc, deps)
    const ready = await markDocumentReady(doc.id, text)
    return ready ?? doc
  } catch {
    const failed = await markDocumentFailed(doc.id)
    return failed ?? doc
  }
}
