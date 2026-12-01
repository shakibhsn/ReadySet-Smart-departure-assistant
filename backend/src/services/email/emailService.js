import { prisma } from '../../config/database.js'
import { emailConfig, formatFrom } from '../../config/email.config.js'
import { logger, maskEmail } from '../../utils/logger.js'
import { createConfiguredProvider } from './providers.js'

/**
 * The ONLY entry point for sending email. Business code builds a template and calls
 * queueEmail() / sendEmail(); it never imports a provider SDK.
 *
 * Guarantees
 *  - Never throws (a provider outage must not crash the server or fail an unrelated request).
 *  - Every attempt is recorded in email_logs WITHOUT tokens, URLs or message bodies.
 *  - Important emails get a bounded number of retries with exponential backoff, only for
 *    retryable provider errors. The same idempotency key is reused across retries.
 *  - `dedupeKey` (unique in the DB) makes a send happen at most once, even across processes.
 *  - Status ACCEPTED means "the provider accepted it", NOT "delivered to an inbox".
 */

let provider = null
const getProvider = () => (provider ??= createConfiguredProvider())

/** Swap the provider (tests, or a future Brevo implementation). */
export function setEmailProvider(next) {
  provider = next
}

const pending = new Set()

/** Fire-and-forget send. The HTTP response never waits for (or reveals the timing of) the email. */
export function queueEmail(args) {
  const task = sendEmail(args)
    .catch(() => {})
    .finally(() => pending.delete(task))
  pending.add(task)
}

/** Resolves when all queued emails have finished (used by tests and graceful shutdown). */
export async function idle() {
  while (pending.size > 0) await Promise.all([...pending])
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function updateLog(id, data) {
  if (!id) return
  try {
    await prisma.emailLog.update({ where: { id }, data })
  } catch (err) {
    logger.error('email.log_update_failed', { code: err?.code })
  }
}

/** A row left PENDING / RETRYING longer than this is treated as stuck (the process died while sending). */
export const STUCK_AFTER_MS = 10 * 60_000
/** A reminder is given up on after this many provider attempts in total (across sweeps). */
export const MAX_TOTAL_ATTEMPTS = 9
/** A failed reminder is retried by a later sweep, but not more often than this (the reminder's own 30-minute window also ends it). */
export const RETRY_COOLDOWN_MS = 5 * 60_000

/**
 * Takes over an email row that FAILED, or has been stuck unsent, so the next sweep retries it instead of leaving the
 * reminder undelivered for ever. Atomic: the row is claimed with a conditional update on its last-changed time, so two
 * processes cannot both retry it. Sent (ACCEPTED) rows are never reclaimed, so nothing is ever delivered twice.
 */
async function reclaimLog(dedupeKey, now = new Date()) {
  try {
    const row = await prisma.emailLog.findUnique({ where: { dedupeKey } })
    if (!row || row.status === 'ACCEPTED' || row.attempts >= MAX_TOTAL_ATTEMPTS) return null
    const stuck = (row.status === 'PENDING' || row.status === 'RETRYING') && now.getTime() - row.updatedAt.getTime() > STUCK_AFTER_MS
    const age = now.getTime() - row.updatedAt.getTime()
    if (!(row.status === 'FAILED' && age >= RETRY_COOLDOWN_MS) && !stuck) return null
    const claimed = await prisma.emailLog.updateMany({ where: { id: row.id, updatedAt: row.updatedAt, status: row.status }, data: { status: 'PENDING', errorCode: null } })
    return claimed.count === 1 ? row : null
  } catch (err) {
    logger.error('email.reclaim_failed', { code: err?.code })
    return null
  }
}

/**
 * @param {{ type: string, to: string, userId?: string|null, template: { subject: string, html: string, text: string }, dedupeKey?: string|null }} args
 * @returns {Promise<{ status: 'ACCEPTED' | 'FAILED' | 'DUPLICATE', logId: string|null }>}
 */
export async function sendEmail({ type, to, userId = null, template, dedupeKey = null }) {
  const recipient = to.trim().toLowerCase()
  let activeProvider
  let log = null

  try {
    activeProvider = getProvider()
    log = await prisma.emailLog.create({
      data: { userId, emailType: type, recipient, provider: activeProvider.name, status: 'PENDING', dedupeKey },
    })
  } catch (err) {
    if (err?.code === 'P2002') {
      // The same reminder was tried before. If that attempt failed for good or got stuck (a crash mid-send), one process may take it over.
      const taken = dedupeKey ? await reclaimLog(dedupeKey) : null
      if (!taken) return { status: 'DUPLICATE', logId: null } // already sent / being sent / retried too often
      log = taken
    } else {
    logger.error('email.setup_failed', { type, code: err?.code ?? err?.name })
    if (!activeProvider) return { status: 'FAILED', logId: null }
    // Logging failed but the provider is available: still try to deliver an important email.
    }
  }

  const { maxAttempts, baseDelayMs } = emailConfig.retry
  const attemptsBefore = log?.attempts ?? 0 // earlier tries of a reclaimed reminder

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const result = await activeProvider.send({
        to: recipient,
        from: formatFrom(),
        subject: template.subject,
        html: template.html,
        text: template.text,
        idempotencyKey: log?.id ? `readyset/${type}/${log.id}` : undefined,
      })
      await updateLog(log?.id, { status: 'ACCEPTED', attempts: attemptsBefore + attempt, providerMessageId: result.id ?? null, errorCode: null })
      logger.info('email.accepted', { type, to: maskEmail(recipient), provider: activeProvider.name, attempt, messageId: result.id ?? null })
      return { status: 'ACCEPTED', logId: log?.id ?? null }
    } catch (err) {
      const code = err?.code ?? err?.name ?? 'provider_error'
      const retryable = Boolean(err?.retryable) && attempt < maxAttempts
      await updateLog(log?.id, { status: retryable ? 'RETRYING' : 'FAILED', attempts: attemptsBefore + attempt, errorCode: String(code).slice(0, 60) })
      logger.warn(retryable ? 'email.retrying' : 'email.failed', { type, to: maskEmail(recipient), provider: activeProvider.name, attempt, code })
      if (!retryable) break
      await sleep(baseDelayMs * 2 ** (attempt - 1))
    }
  }
  return { status: 'FAILED', logId: log?.id ?? null }
}
