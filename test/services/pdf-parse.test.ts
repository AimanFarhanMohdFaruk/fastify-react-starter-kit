import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { parsePdf } from '../../app/services/parse-document'

/** Minimal one-page PDF with a single Helvetica text run. */
function helloPdf(): Buffer {
  const stream = 'BT /F1 12 Tf 10 100 Td (Hello PDF) Tj ET'
  const objects = [
    '1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n',
    '2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj\n',
    '3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources<< /Font<< /F1 5 0 R >> >> >>endobj\n',
    `4 0 obj<< /Length ${stream.length} >>stream\n${stream}\nendstream\nendobj\n`,
    '5 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj\n',
  ]
  let body = '%PDF-1.1\n'
  const offsets = [0]
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body))
    body += obj
  }
  const xrefStart = Buffer.byteLength(body)
  body += `xref\n0 6\n0000000000 65535 f \n`
  for (let i = 1; i <= 5; i++) {
    body += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  body += `trailer<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`
  return Buffer.from(body)
}

describe('parsePdf', () => {
  test('extracts text from a small PDF', async () => {
    const result = await parsePdf(helloPdf())
    assert.equal(result.pages.length, 1)
    assert.match(result.pages[0].text, /Hello PDF/)
  })
})
