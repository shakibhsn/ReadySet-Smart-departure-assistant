import { createApp } from './app.js'
import { prisma } from './config/database.js'
import { emailConfig } from './config/email.config.js'
import { env, databaseNameOf } from './config/env.js'
import { idle } from './services/email/emailService.js'
import { startNotificationScheduler, stopNotificationScheduler } from './services/notification/notificationSweep.service.js'
import { startReminderScheduler, stopReminderScheduler } from './services/reminder.service.js'

const app = createApp()

const server = app.listen(env.PORT, () => {
  // Log the database NAME only (never the full URL, it contains the password).
  console.log(`ReadySet API listening on port ${env.PORT} (${env.NODE_ENV}), database "${databaseNameOf(env.DATABASE_URL)}"`)
  console.log(`Email: mode=${emailConfig.mode} provider=${emailConfig.provider} verificationRequired=${emailConfig.verificationRequired} reminders=${emailConfig.remindersEnabled}`)
  startReminderScheduler()
  startNotificationScheduler() // one timer for ALL users and events
})

const shutdown = async () => {
  // Open keep-alive connections can hold server.close() forever: give in-flight work 10 seconds, then leave anyway.
  setTimeout(() => process.exit(1), 10_000).unref()
  stopReminderScheduler()
  stopNotificationScheduler()
  server.close(async () => {
    await idle() // let queued emails finish
    await prisma.$disconnect()
    process.exit(0)
  })
}
// A rejected promise nobody handled is logged (message only: it may carry user input) instead of silently ending the process.
process.on('unhandledRejection', (reason) => console.error('Unhandled promise rejection:', reason?.name ?? typeof reason, reason?.code ?? ''))
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
