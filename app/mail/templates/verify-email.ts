import type { SendEmailInput } from '../../mail'

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

/** Build the email-verification message — content only, no transport. */
export function verifyEmail(email: string, url: string): SendEmailInput {
  const safeUrl = escapeHtml(url)
  return {
    to: email,
    subject: 'Verify your email',
    text: `Open this link to verify your email:\n\n${url}\n`,
    html: `<p>Open this link to verify your email:</p><p><a href="${safeUrl}">Verify email</a></p><p>${safeUrl}</p>`,
  }
}
