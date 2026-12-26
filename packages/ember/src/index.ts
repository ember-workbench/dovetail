export { default as DovetailService } from './services/dovetail.ts'
export type { DocOptions, DovetailConfig, PresenceTimings } from './services/dovetail.ts'
export { default as DovetailOutboxService } from './services/dovetail-outbox.ts'
export type { OutboxConfig } from './services/dovetail-outbox.ts'
export { LiveDoc, LivePresence } from './live.ts'
export { TrackedSharedMap } from './tracked-map.ts'
export type { PresenceSource } from './live.ts'
export { connectionLabel, connectionStatus } from './status.ts'
export type { ConnectionStatus } from './status.ts'
export { default as ConnectionBadge } from './components/dovetail/connection-badge.gts'
export type { ConnectionBadgeSignature } from './components/dovetail/connection-badge.gts'
export { default as AvatarStack } from './components/dovetail/avatar-stack.gts'
export type { AvatarStackSignature } from './components/dovetail/avatar-stack.gts'
export { default as DeadLetters } from './components/dovetail/dead-letters.gts'
export type { DeadLettersSignature } from './components/dovetail/dead-letters.gts'
export { default as LiveCursors } from './components/dovetail/live-cursors.gts'
export type { LiveCursorsSignature } from './components/dovetail/live-cursors.gts'
export { default as Presence } from './components/dovetail/presence.gts'
export type { PresenceSignature } from './components/dovetail/presence.gts'
export { default as SyncStatus } from './components/dovetail/sync-status.gts'
export type { SyncStatusSignature } from './components/dovetail/sync-status.gts'
export { default as Typing } from './components/dovetail/typing.gts'
export type { TypingSignature } from './components/dovetail/typing.gts'
export {
  describeError,
  describeWrite,
  initials,
  isSafeAvatarUrl,
  people,
  safeColor,
  relativePointer,
  typingNames,
} from './people.ts'
export type { Person } from './people.ts'
export { syncStatus, typingText } from './status.ts'
export { messages } from './messages.ts'
export type { Translate } from './i18n.ts'
export type { SyncStatusState } from './status.ts'
