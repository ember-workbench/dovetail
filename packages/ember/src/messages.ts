import type { Message } from './message.ts'

/**
 * Every string that `@dovetail-ts/ember` shows, in English, in the msgid shape. A translator
 * (`translator:main`) changes them. An argument (`@label`) still has priority.
 */
export const messages = {
  connectionOnline: { id: 'dovetail.connection.online', message: 'Online' },
  connectionConnecting: { id: 'dovetail.connection.connecting', message: 'Connecting' },
  connectionReconnecting: { id: 'dovetail.connection.reconnecting', message: 'Reconnecting' },
  connectionOffline: { id: 'dovetail.connection.offline', message: 'Offline' },
  connectionQueued: {
    id: 'dovetail.connection.queued',
    message: '{label} · {count} queued',
    description: 'The label is the state of the connection. The count is the queued writes.',
  },
  syncSaved: { id: 'dovetail.sync.saved', message: 'Saved' },
  syncSyncing: {
    id: 'dovetail.sync.syncing',
    message: 'Syncing {count} change',
    plural: 'Syncing {count} changes',
  },
  syncOfflineSaved: { id: 'dovetail.sync.offlineSaved', message: 'Offline: all changes saved' },
  syncOfflineWaiting: {
    id: 'dovetail.sync.offlineWaiting',
    message: 'Offline: {count} change waits',
    plural: 'Offline: {count} changes wait',
  },
  typingOne: { id: 'dovetail.typing.one', message: '{name} is typing' },
  typingTwo: { id: 'dovetail.typing.two', message: '{first} and {second} are typing' },
  typingMany: { id: 'dovetail.typing.many', message: '{count} people are typing' },
  avatarStackLabel: { id: 'dovetail.avatar-stack.label', message: 'People in this room' },
  avatarStackSelf: { id: 'dovetail.avatar-stack.self', message: '{name} (you)' },
  avatarStackPerson: {
    id: 'dovetail.avatar-stack.person',
    message: '{name}, {status}',
    description: 'The text of an avatar for a screen reader. The status is online or away.',
  },
  avatarStackOnline: { id: 'dovetail.avatar-stack.online', message: 'online' },
  avatarStackAway: { id: 'dovetail.avatar-stack.away', message: 'away' },
  avatarStackOverflow: { id: 'dovetail.avatar-stack.overflow', message: '{count} more: {names}' },
  editorLabel: { id: 'dovetail.editor.label', message: 'Document' },
  deadLettersLabel: { id: 'dovetail.dead-letters.label', message: 'Failed changes' },
  deadLettersSummary: {
    id: 'dovetail.dead-letters.summary',
    message: '{count} change failed',
    plural: '{count} changes failed',
  },
  deadLettersRetry: { id: 'dovetail.dead-letters.retry', message: 'Retry' },
  deadLettersDiscard: { id: 'dovetail.dead-letters.discard', message: 'Discard' },
  deadLettersEmptyTitle: { id: 'dovetail.dead-letters.emptyTitle', message: 'No failed changes' },
  deadLettersEmptyDescription: {
    id: 'dovetail.dead-letters.emptyDescription',
    message: 'The server accepted each change.',
  },
  lockLabel: { id: 'dovetail.lock.label', message: 'The lock of this record' },
  lockFree: { id: 'dovetail.lock.free', message: 'No user edits this record.' },
  lockMine: {
    id: 'dovetail.lock.mine',
    message: 'You edit this record. Other users cannot change it.',
  },
  lockTheirs: { id: 'dovetail.lock.theirs', message: '{name} edits this record.' },
  lockTheirsNoName: {
    id: 'dovetail.lock.theirsNoName',
    message: 'Another user edits this record.',
  },
  lockLost: { id: 'dovetail.lock.lost', message: '{name} took the lock from you.' },
  lockLostNoName: {
    id: 'dovetail.lock.lostNoName',
    message: 'Another user took the lock from you.',
  },
  lockEdit: { id: 'dovetail.lock.edit', message: 'Edit' },
  lockDone: { id: 'dovetail.lock.done', message: 'Done' },
  lockTakeOver: { id: 'dovetail.lock.takeOver', message: 'Take over' },
  lockError: {
    id: 'dovetail.lock.error',
    message: 'The lock request failed: {error}',
  },
  fieldPresenceLabel: {
    id: 'dovetail.field-presence.label',
    message: 'In this field: {names}',
    description: 'The names of the other users whose cursor is in a form field.',
  },
  auditLabel: { id: 'dovetail.audit.label', message: 'Audit trail' },
  auditEmptyTitle: { id: 'dovetail.audit.emptyTitle', message: 'No events yet' },
  auditEmptyDescription: {
    id: 'dovetail.audit.emptyDescription',
    message: 'Each change of this record shows here.',
  },
  auditSystem: {
    id: 'dovetail.audit.system',
    message: 'The system',
    description: 'The actor of an event that no user did.',
  },
  auditTitle: {
    id: 'dovetail.audit.title',
    message: '{actor} {action} {target}',
    description: 'As "Ana updated note 1". The action is a word of the app.',
  },
  auditChange: {
    id: 'dovetail.audit.change',
    message: '{field}: {before} → {after}',
    description: 'One changed field of an event, with its value before and after.',
  },
  auditNoValue: {
    id: 'dovetail.audit.noValue',
    message: 'empty',
    description: 'In place of a value that is empty.',
  },
  auditBroken: {
    id: 'dovetail.audit.broken',
    message: 'This event does not match its hash',
  },
  auditLoadOlder: { id: 'dovetail.audit.loadOlder', message: 'Load older' },
  jobQueued: { id: 'dovetail.job.queued', message: 'Queued' },
  jobRunning: { id: 'dovetail.job.running', message: 'Running' },
  jobSucceeded: { id: 'dovetail.job.succeeded', message: 'Done' },
  jobFailed: { id: 'dovetail.job.failed', message: 'Failed' },
  jobCancelled: { id: 'dovetail.job.cancelled', message: 'Cancelled' },
  jobUnits: {
    id: 'dovetail.job.units',
    message: '{done} of {total}',
    description: 'The units of a job that are done, and the units in all, as rows.',
  },
  jobPercent: { id: 'dovetail.job.percent', message: '{percent}%' },
  jobStatus: {
    id: 'dovetail.job.status',
    message: '{name}: {state}',
    description: 'A screen reader says it when the state of a job changes, as "Export: Done".',
  },
  jobCancel: { id: 'dovetail.job.cancel', message: 'Cancel' },
  jobLogLabel: { id: 'dovetail.job.logLabel', message: 'Log of {name}' },
  jobListLabel: { id: 'dovetail.job-list.label', message: 'Jobs' },
  jobListEmptyTitle: { id: 'dovetail.job-list.emptyTitle', message: 'No jobs' },
  jobListEmptyDescription: {
    id: 'dovetail.job-list.emptyDescription',
    message: 'Work that takes a long time shows here.',
  },
  jobListDismiss: { id: 'dovetail.job-list.dismiss', message: 'Clear finished' },
  describeSave: { id: 'dovetail.write.save', message: 'Save {type} {id}' },
  describeSaveMany: { id: 'dovetail.write.saveMany', message: 'Save {count} records' },
  describeSaveEmpty: { id: 'dovetail.write.saveEmpty', message: 'Save' },
  describeDelete: { id: 'dovetail.write.delete', message: 'Delete {type} {id}' },
  describeRefused: {
    id: 'dovetail.write.refused',
    message: 'The server refused the change ({status})',
    description: 'Shown when the server gave no error text. The status is the HTTP status.',
  },
} satisfies Record<string, Message>
