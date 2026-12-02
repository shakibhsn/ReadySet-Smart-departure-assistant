import { z } from 'zod'

const text = (max) => z.string().trim().min(1).max(max)

// The same shape the browser validates (src/lib/weatherLocation.js normalizeLocation). Strict: unknown fields are rejected.
export const weatherLocationSchema = z.strictObject({
  name: text(120),
  area: z.string().trim().max(200).nullable().optional(),
  latitude: z.number({ error: 'latitude must be a number' }).min(-90).max(90),
  longitude: z.number({ error: 'longitude must be a number' }).min(-180).max(180),
  country: z.string().trim().max(120).nullable().optional(),
  source: z.enum(['search', 'gps']).optional(),
})
