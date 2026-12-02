import { existsSync, readFileSync } from 'node:fs'
import dotenv from 'dotenv'
import { z } from 'zod'
import { checkRuntime, parseEnvText } from '../../scripts/dbGuard.mjs'

// Values that were already in the environment (the shell) BEFORE the env file is loaded. dotenv never
// overrides them, so we must be able to detect a shell value that disagrees with the file.
const shellDatabaseUrl = process.env.DATABASE_URL
const envFilePath = process.env.NODE_ENV === 'test' ? '.env.test' : '.env'

// Tests load .env.test so they can never pick up the development database by accident.
dotenv.config({
  path: envFilePath,
  quiet: true,
})

// Empty values in a .env file ("KEY=") count as "not set".
const blank = (s) => z.preprocess((v) => (v === '' ? undefined : v), s)
const flag = z.enum(['true', 'false']).default('false').transform((v) => v === 'true')

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(5174),
  DATABASE_URL: z
    .string()
    .min(1, 'is required')
    .refine((v) => /^postgres(ql)?:\/\//.test(v), 'must be a postgresql:// URL'),
  JWT_SECRET: z.string().min(32, 'must be at least 32 characters'),
  JWT_EXPIRES_IN: z
    .string()
    .regex(/^[1-9]\d*(s|m|h|d|w)$/, 'must look like 15m, 12h or 1d')
    .default('1d'),
  FRONTEND_URL: z.url('must be a valid URL, e.g. http://localhost:5173'),
  BCRYPT_ROUNDS: z.coerce.number().int().min(4).max(15).default(12),

  // ---- Email (see README "Email system") ----
  EMAIL_PROVIDER: blank(z.enum(['resend']).default('resend')),
  // console = print a preview, never send. provider = really send through EMAIL_PROVIDER.
  EMAIL_MODE: blank(z.enum(['console', 'provider']).default('console')),
  RESEND_API_KEY: blank(z.string().min(10).optional()),
  EMAIL_FROM: blank(z.email('must be a plain email address such as no-reply@mail.example.com').optional()),
  EMAIL_FROM_NAME: blank(z.string().min(1).max(60).default('ReadySet')),
  // Base URL used in links inside emails (the FRONTEND). Defaults to FRONTEND_URL.
  APP_BASE_URL: blank(z.url('must be a valid URL').optional()),
  SUPPORT_EMAIL: blank(z.email().optional()),
  EMAIL_VERIFICATION_REQUIRED: blank(flag),
  EMAIL_REMINDERS_ENABLED: blank(flag),

  // Number of reverse proxies (load balancer, CDN) in front of the API whose X-Forwarded-For header may be trusted, so per-IP rate
  // limits see the real client. 0 = none (direct connections). Never set it higher than the real number of proxies: clients could then spoof their IP.
  TRUST_PROXY: blank(z.coerce.number().int().min(0).max(5).default(0)),

  // ---- AI Departure Assistant (optional: without a key the assistant answers from rules, never from a model) ----
  // Weather & Explore: the Overpass (OpenStreetMap) API used for nearby places. The public instance is shared and rate limited.
  // One URL, or several separated by commas (tried in order: the main server can be slow, so a mirror is the fallback).
  OVERPASS_URL: blank(z.string().default('https://overpass-api.de/api/interpreter,https://overpass.kumi.systems/api/interpreter').refine((v) => v.split(',').map((u) => u.trim()).filter(Boolean).every((u) => z.url().safeParse(u).success), 'must be one or more valid URLs separated by commas')),

  // Travel-time estimates (Smart Departure): none = off (users enter the time themselves). The key is a secret: backend/.env only, never VITE_*.
  ROUTING_PROVIDER: blank(z.enum(['none', 'openrouteservice', 'osrm']).default('none')),
  ROUTING_API_KEY: blank(z.string().min(10).optional()),
  ROUTING_URL: blank(z.url('must be a valid URL').optional()),

  // Web Push (browser notifications that arrive even when ReadySet is closed). Generate once with: npx web-push generate-vapid-keys
  // The PRIVATE key is a secret: backend/.env only, never VITE_*, never logged. The subject is a contact: mailto:you@example.com or an https URL.
  VAPID_PUBLIC_KEY: blank(z.string().min(60).max(100).regex(/^[A-Za-z0-9_-]+$/, 'must be a URL-safe base64 key').optional()),
  VAPID_PRIVATE_KEY: blank(z.string().min(30).max(60).regex(/^[A-Za-z0-9_-]+$/, 'must be a URL-safe base64 key').optional()),
  VAPID_SUBJECT: blank(z.string().regex(/^(mailto:[^\s@]+@[^\s@]+|https:\/\/\S+)$/,'must be mailto:you@example.com or an https URL').optional()),

  // OpenRouter (https://openrouter.ai): one key, many models. ASSISTANT_MODEL is an OpenRouter model id such as openai/gpt-5.2.
  OPENROUTER_API_KEY: blank(z.string().min(10).optional()),
  ASSISTANT_MODEL: blank(z.string().min(3).max(100).regex(/^[A-Za-z0-9._:/-]+$/, 'must be an OpenRouter model id such as openai/gpt-5.2').default('openai/gpt-5.2')),
})

/** Name of the database inside a postgres URL (never log the rest of the URL: it has the password). */
export const databaseNameOf = (url) => {
  try {
    return decodeURIComponent(new URL(url).pathname.replace(/^\//, ''))
  } catch {
    return ''
  }
}

function loadEnv() {
  const result = schema.safeParse(process.env)
  if (!result.success) {
    // Print variable names and reasons only, never values.
    const lines = result.error.issues.map((i) => `  - ${i.path.join('.') || 'env'}: ${i.message}`)
    console.error(`Invalid or missing environment configuration:\n${lines.join('\n')}`)
    console.error('Copy backend/.env.example to backend/.env and fill in the values.')
    process.exit(1)
  }
  const env = result.data

  // Database isolation (development and test): ReadySet may only use its own isolated databases, on the
  // approved local server. Runs before anything can open a database connection.
  const fileDatabaseUrl = existsSync(envFilePath) ? parseEnvText(readFileSync(envFilePath, 'utf8')).DATABASE_URL : undefined
  const isolationProblems = checkRuntime({
    nodeEnv: env.NODE_ENV,
    databaseUrl: env.DATABASE_URL,
    shellDatabaseUrl,
    fileDatabaseUrl,
    shadowUrl: process.env.SHADOW_DATABASE_URL || undefined,
    present: ['DIRECT_URL', 'TEST_DATABASE_URL'].filter((n) => process.env[n]),
  })
  if (isolationProblems.length > 0) {
    console.error(`Refusing to start: the database configuration is not ReadySet's isolated setup:\n${isolationProblems.map((p) => `  - ${p}`).join('\n')}\nSee README "Isolated PostgreSQL environment". No database connection was opened.`)
    process.exit(1)
  }
  // SHADOW_DATABASE_URL is a development-only Prisma setting (migrate dev). It is not a runtime variable:
  // refuse to start in production if it leaked in, so a local shadow URL can never be inherited there.
  if (env.NODE_ENV === 'production' && process.env.SHADOW_DATABASE_URL) {
    console.error('Refusing to start: SHADOW_DATABASE_URL must not be set in production (it is for local `prisma migrate dev` only).')
    process.exit(1)
  }
  // ---- Web Push configuration safety checks (names only, never values) ----
  const vapid = [env.VAPID_PUBLIC_KEY, env.VAPID_PRIVATE_KEY, env.VAPID_SUBJECT]
  if (vapid.some(Boolean) && !vapid.every(Boolean)) {
    console.error('Invalid Web Push configuration:\n  - set all of VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT, or none of them')
    process.exit(1)
  }
  // ---- Routing configuration safety checks (names only, never values) ----
  const routingProblems = []
  if (env.ROUTING_PROVIDER === 'openrouteservice' && !env.ROUTING_API_KEY) routingProblems.push('ROUTING_API_KEY is required when ROUTING_PROVIDER=openrouteservice')
  if (env.ROUTING_PROVIDER === 'osrm' && !env.ROUTING_URL) routingProblems.push('ROUTING_URL is required when ROUTING_PROVIDER=osrm')
  if (env.ROUTING_PROVIDER === 'osrm' && env.NODE_ENV === 'production' && /router\.project-osrm\.org/i.test(env.ROUTING_URL ?? '')) routingProblems.push('the public OSRM demo server may not be used in production (run your own OSRM or use openrouteservice)')
  if (routingProblems.length > 0) {
    console.error(`Invalid routing configuration:\n${routingProblems.map((p) => `  - ${p}`).join('\n')}`)
    process.exit(1)
  }
  // ---- Email configuration safety checks (names only, never values) ----
  const emailProblems = []
  if (env.EMAIL_MODE === 'provider') {
    if (!env.RESEND_API_KEY) emailProblems.push('RESEND_API_KEY is required when EMAIL_MODE=provider')
    if (!env.EMAIL_FROM) emailProblems.push('EMAIL_FROM is required when EMAIL_MODE=provider')
  }
  if (env.NODE_ENV === 'production' && env.EMAIL_MODE !== 'provider') {
    emailProblems.push('EMAIL_MODE must be "provider" in production (console mode would silently drop every email)')
  }
  if (env.NODE_ENV === 'test' && env.EMAIL_MODE === 'provider') {
    emailProblems.push('EMAIL_MODE=provider is not allowed in tests (automated tests must never send real email)')
  }
  if (emailProblems.length > 0) {
    console.error(`Invalid email configuration:\n${emailProblems.map((p) => `  - ${p}`).join('\n')}`)
    process.exit(1)
  }

  return Object.freeze({ ...env, APP_BASE_URL: (env.APP_BASE_URL ?? env.FRONTEND_URL).replace(/\/$/, '') })
}

export const env = loadEnv()
