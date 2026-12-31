import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { admin, magicLink } from 'better-auth/plugins'
import { db } from '../db'
import { getMailer } from '../mail'
import { magicLinkEmail } from '../mail/templates/magic-link'
import { verifyEmail } from '../mail/templates/verify-email'
import * as schema from './schema'

function trustedProxies(): string[] | undefined {
  const raw = process.env.TRUST_PROXY?.trim()
  if (!raw || raw === 'false' || raw === '0') return undefined
  return raw.split(',').map((part) => part.trim()).filter(Boolean)
}

export const auth = betterAuth({
  database: drizzleAdapter(db, {
    provider: 'pg',
    schema: {
      user: schema.user,
      session: schema.session,
      account: schema.account,
      verification: schema.verification,
    },
  }),
  secret: process.env.BETTER_AUTH_SECRET,
  baseURL: process.env.BETTER_AUTH_URL ?? process.env.APP_URL ?? 'http://localhost:3000',
  emailAndPassword: {
    enabled: true,
  },
  emailVerification: {
    sendOnSignUp: true,
    sendVerificationEmail: async ({ user, url }) => {
      await getMailer().send(verifyEmail(user.email, url))
    },
  },
  advanced: {
    ipAddress: {
      trustedProxies: trustedProxies(),
    },
  },
  plugins: [
    admin({
      defaultRole: 'user',
      adminRoles: ['admin'],
    }),
    magicLink({
      storeToken: 'hashed',
      sendMagicLink: async ({ email, url }) => {
        await getMailer().send(magicLinkEmail(email, url))
      },
    }),
  ],
  trustedOrigins: [process.env.APP_URL ?? 'http://localhost:3000'],
})

export type SessionUser = typeof auth.$Infer.Session.user

/** True when the admin-plugin ban is active (no expiry, or expiry in the future). */
export function isUserBanned(user: {
  banned?: boolean | null
  banExpires?: Date | string | null
}): boolean {
  if (!user.banned) return false
  if (user.banExpires == null) return true
  return new Date(user.banExpires).getTime() > Date.now()
}
