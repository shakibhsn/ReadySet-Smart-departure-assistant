import { z } from 'zod'

const point = z.strictObject({
  latitude: z.number({ error: 'latitude must be a number' }).min(-90).max(90),
  longitude: z.number({ error: 'longitude must be a number' }).min(-180).max(180),
})

export const estimateSchema = z
  .strictObject({ origin: point, destination: point })
  .refine((v) => !(v.origin.latitude === v.destination.latitude && v.origin.longitude === v.destination.longitude), { path: ['destination'], message: 'The start and the destination are the same place' })
