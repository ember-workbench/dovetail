// The browser entry: the server core, the memory stores and the in-page server. It has no Node
// HTTP code and no `ws`, so a page (a demo, a story) can run a full server.
export { DovetailServer, SERVER_ORIGIN, createDovetailServer } from './server'
export type {
  AccessTarget,
  DovetailServerOptions,
  NotifyPayload,
  RoomAction,
  ServerClock,
  ServerDocHandle,
  ServerLimits,
  RoomGuard,
  SnapshotProvider,
  User,
  WriteContext,
  WriteResult,
} from './server'
export { turnCredentials } from './turn'
export type { TurnCredentialOptions } from './turn'
export { MemoryDocPersistence, MemoryNotificationStore, TooLargeError } from './stores'
export type {
  DocPersistence,
  NotificationChanges,
  NotificationPage,
  NotificationQuery,
  NotificationStore,
} from './stores'
export { inPageServer } from './in-page'
export type { InPageNetwork, InPageServer } from './in-page'
export {
  AuditConflict,
  MemoryAuditStore,
  REDACTED,
  auditHash,
  auditTrail,
  verifyAuditChain,
} from './audit'
export type {
  AuditCheck,
  AuditInit,
  AuditPage,
  AuditServer,
  AuditStore,
  AuditTrail,
  AuditTrailOptions,
} from './audit'
export { MemoryJobStore, trackJobs } from './jobs'
export type {
  JobHandle,
  JobInit,
  JobServer,
  JobStore,
  JobTracker,
  JobTrackerOptions,
  OtelApi,
  OtelSpan,
  StoredJob,
} from './jobs'
export { MemoryLockStore, recordLocks } from './locks'
export type { LockResult, LockServer, LockStore, RecordLocks, RecordLocksOptions } from './locks'
export { CommentError, MemoryCommentStore, recordComments } from './comments'
export type {
  CommentInit,
  CommentServer,
  CommentStore,
  RecordComments,
  RecordCommentsOptions,
} from './comments'
export { MemoryAiStore, aiResponses } from './ai'
export type {
  AiResponseEnd,
  AiResponseHandle,
  AiResponseInit,
  AiResponses,
  AiResponsesOptions,
  AiServer,
  AiStore,
  AiWork,
  StoredAiResponse,
} from './ai'
export { MemoryWebhookStore, isPublicHttpsUrl, webhooks } from './webhooks'
export type {
  InboundWebhook,
  OutboundWebhook,
  StoredWebhook,
  WebhookEndpoint,
  WebhookServer,
  WebhookSource,
  WebhookStore,
  Webhooks,
  WebhooksOptions,
} from './webhooks'
export { githubWebhook, signWebhook, standardWebhook, stripeWebhook } from './webhook-signature'
export type {
  ToleranceOptions,
  VerifiedWebhook,
  WebhookRequest,
  WebhookVerifier,
} from './webhook-signature'
export { MemoryTileStore, tiles } from './tiles'
export type {
  OtelMetricsApi,
  StoredTile,
  TileInit,
  TileServer,
  TileStore,
  Tiles,
  TilesOptions,
} from './tiles'
export { MemorySupportStore, SupportError, supportChat } from './support'
export type {
  SupportChat,
  SupportChatOptions,
  SupportSend,
  SupportServer,
  SupportStart,
  SupportStore,
} from './support'
