// xiaocong-life —— 小丛生活进程与连续心跳调度（S1b）。

export { formatLocalTime, periodOfHour } from './lib/clock-text.mjs'

export {
  MIN_INTERVAL_MS,
  MAX_INTERVAL_MS,
  BASE_INTERVAL_MS,
  SLEEP_INTERVAL_MS,
  MAX_INTERVAL_DELTA_MS,
  computeChangeRatePerHour,
  rawIntervalForRate,
  nextIntervalMs,
} from './lib/scheduler.mjs'

export { renderStateSummary } from './lib/projection.mjs'

export {
  TRACE_FILENAME,
  TRACE_MAX_COUNT,
  TRACE_RENDER_MAX,
  TRACE_TTL_MS,
  relationWeightFor,
  evaluateInteraction,
  deriveMoodView,
  traceActiveStrength,
  filterActiveTraces,
  readEmotionTraces,
  writeEmotionTraces,
  appendEmotionTrace,
} from './lib/emotion-trace.mjs'

export { appendSampleLog, rotateEventsIfNeeded } from './lib/logger.mjs'

export { LifeRunner } from './lib/runner.mjs'

export {
  THOUGHTS_FILENAME,
  MAX_ACTIVE_THOUGHTS,
  MAX_CLOSED_THOUGHTS,
  MIN_ACTIVE_THOUGHT_STRENGTH,
  VISIBILITY_PUBLIC,
  VISIBILITY_OWNER_PRIVATE,
  normalizeVisibility,
  isThoughtVisibleInScope,
  thoughtsPathFor,
  createEmptyThoughtStore,
  readThoughts,
  writeThoughts,
  describeThought,
  addThought,
  deferThought,
  resolveThought,
  evaluateThoughtDecay,
} from './lib/thoughts.mjs'

export {
  normalizeScope,
  readPublicTopicSubjects,
  buildTopicSignals,
} from './lib/topic-signals.mjs'

export {
  ACTIVITY_FILENAME,
  JOURNAL_FILENAME,
  INTERESTS_FILENAME,
  DEFAULT_DECISION_INTERVAL_MS,
  DEFAULT_DECISION_MIN_MS,
  DEFAULT_DECISION_MAX_MS,
  DEFAULT_EXTERNAL_COOLDOWN_MS,
  DEFAULT_MIN_DECISION_COOLDOWN_MS,
  DEFAULT_DECIDER_TIMEOUT_MS,
  DEFAULT_BACKGROUND_LEASE_MS,
  VALID_ACTIONS,
  pruneExpiredBackground,
  computeDecisionIntervalMs,
  createEmptyActivity,
  readActivity,
  writeActivity,
  readInterests,
  writeInterests,
  appendJournalEntry,
  appendActionLog,
  readRecentActions,
  buildAutonomyPrompt,
  parseAndValidateDecision,
  AutonomyEngine,
} from './lib/autonomy.mjs'

export {
  DEFAULT_DSH_HOME,
  DEFAULT_DSH_BASE_URL,
  DEFAULT_SESSION_KEY,
  DEFAULT_AGENT_PRESET,
  DEFAULT_PLAYGROUND_DIR,
  DEFAULT_TURN_TIMEOUT_MS,
  readDshSecret,
  mintDshCookie,
  createDshDecider,
} from './lib/dsh-decider.mjs'

export { MemoryBridge, createMemoryBridge } from './lib/memory-bridge.mjs'

export {
  LIFECYCLE_FILENAME,
  TOMBSTONES_FILENAME,
  SELF_NOTES_FILENAME,
  DAY_MS,
  DEFAULT_ARCHIVE_AFTER_DAYS,
  DEFAULT_DELETE_AFTER_DAYS,
  DEFAULT_MAINTENANCE_INTERVAL_MS,
  MAX_SELF_UPDATES_PER_RUN,
  STABLE_WEIGHT_THRESHOLD,
  MAX_BROADCAST_LIMIT,
  LOW_IMPORTANCE_THRESHOLD,
  readLifecycleState,
  writeLifecycleState,
  runMemoryMaintenance,
  createEmptySelfNotes,
  readSelfNotes,
  writeSelfNotes,
  consolidateSelfNotes,
  selectSelfBroadcast,
} from './lib/memory-lifecycle.mjs'

export {
  SOCIAL_RELATIONS_FILENAME,
  MAX_SOCIAL_PEOPLE,
  VALID_ROLES,
  STRONG_CHANNELS,
  normalizeIdentityKey,
  resolveTrustLevel,
  allowOwnerPrivilegeFor,
  privacyScopeFor,
  renderPersonContext,
  createEmptySocialStore,
  readSocialRelations,
  writeSocialRelations,
  findPersonByIdentity,
  upsertPerson,
  recordPersonInteraction,
  listPeopleSummary,
} from './lib/social-relations.mjs'
