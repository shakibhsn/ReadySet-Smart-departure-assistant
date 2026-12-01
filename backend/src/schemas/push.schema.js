import { z } from 'zod'
import { MAX_ENDPOINT_LENGTH } from '../services/push/push.service.js'

const b64url = (label, max) => z.string({ error: `${label} is required` }).min(8).max(max).regex(/^[A-Za-z0-9_-]+={0,2}$/, `${label} is not valid`)

export const subscribeSchema = z.strictObject({
  endpoint: z.string({ error: 'endpoint is required' }).max(MAX_ENDPOINT_LENGTH, 'endpoint is too long'),
  keys: z.strictObject({ p256dh: b64url('p256dh', 200), auth: b64url('auth', 60) }),
})

export const unsubscribeSchema = z.strictObject({ endpoint: z.string({ error: 'endpoint is required' }).max(MAX_ENDPOINT_LENGTH) })
