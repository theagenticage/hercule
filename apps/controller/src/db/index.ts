/**
 * The controller's database: one SQLite database, ambient transactions and
 * forward-only migrations.
 */
export {
  afterCommit,
  runAfterCommitUninterruptibly,
  AfterCommit,
  announce,
  announceTaskCardChange,
  type Change,
} from "./after-commit";
export {
  DatabaseError,
  createDatabaseError,
  openDatabase,
  openDatabaseCopy,
  lockDatabaseFile,
  takeControllerLock,
  withReadSnapshot,
  withTransaction,
  type DatabaseFiles,
} from "./client";
export {
  PROFILE_GRANTS_TOPIC,
  RecordChanges,
  RecordChangesLayer,
  type ChangeTopic,
  type RecordChange,
} from "./record-changes";
export { buildMatchExpression, buildPrefixMatchExpression } from "./full-text";
export { mintUuid, uuidFromString, uuidHexToString, uuidToString, UUID_PATTERN } from "./id";
export {
  CursorError,
  dropCursorError,
  decodeCursor,
  decodeIntegerKeyCursor,
  decodeOffsetCursor,
  decodeOwnedCursor,
  encodeCursor,
  encodeIntegerKeyCursor,
  encodeOffsetCursor,
  encodeOwnedCursor,
  buildKeyset,
  buildRelevanceScope,
  buildSearchScope,
  buildPageInputFields,
  buildPage,
  hasSortKeys,
  prepareKeysetListing,
  refuseCursor,
  refuseSortedSearch,
  resolveSortDirection,
  resolveSortKeys,
  type CursorScope,
  type Page,
  type PageRequest,
  type ResolvedSortKey,
  type SortColumn,
} from "./page";
export { MigrationMasterKey } from "./migration-master-key";
export { addSeconds, nowIso } from "./time";
export {
  backupBeforeMigration,
  copyDatabaseTo,
  migrate,
  readDatabaseVersion,
  runMigrations,
  SchemaVersionError,
  SkippedMigrationError,
} from "./migrate";
export { binaryVersion } from "./migrations/index";
export {
  copyDatabaseAndStopWrites,
  resumeWrites,
  stopWrites,
  withFinalTransaction,
} from "./writes";
