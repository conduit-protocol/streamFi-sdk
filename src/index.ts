/** Runtime SDK version for telemetry and supportability. */
export const SDK_VERSION = "0.2.0";
export { ConduitClient } from "./client.js";
export {
  StreamsModule,
  validateStreamParameters,
  calculateVestedPercentage,
  calculateVestedAmount,
  getStreamProgress,
  getStreamStatus,
  isStreamCancellableByAccount,
  simulateWithdraw,
  getRemainingVestingSeconds,
  estimateWithdrawableBalance,
  cancelStream,
  pauseStream,
  resumeStream,
} from "./streams.js";
export type {
  SimulatedWithdraw,
  SimulateWithdrawOptions,
  CancelStreamResult,
  StreamToggleResult,
} from "./streams.js";
export { StreamBuilder, ConduitBatcher } from "./builder.js";
export type { SimulateOptions, SimulationResult } from "./builder.js";
export type {
  BatchOperation,
  BatchExecuteOptions,
  BatchExecuteAsyncOptions,
  BatchChunkProgress,
  BatchResult,
} from "./builder.js";
export { withRetry, isTransientRpcError } from "./with-retry.js";
export type { WithRetryOptions } from "./with-retry.js";
export {
  buildBatchTransactions,
  buildBatchTransactionsSync,
  preBatchSimulate,
  simulateBatch,
  computeBatchIdempotencyHash,
  BatchBuildError,
  BatchPartiallySubmittedError,
  submitBatch,
  mergeFootprints,
  deduplicateFootprint,
  buildDeduplicatedFootprint,
  buildMergedFootprint,
  mergeBatchFootprints,
  mergeSimulationFootprints,
} from "./batch-tx.js";
export type {
  BatchTransactionContext,
  BuiltBatchTransaction,
  ScValType,
  BatchSubmitResult,
  BatchSubmitOutcome,
  BatchTxOutcome,
  BatchTxStatus,
  BatchSubmitOptions,
  BatchSimulationResult,
  FootprintSource,
  BuildableOperation,
  BatchPayload,
  BatchSimulationSummary,
} from "./batch-tx.js";
export {
  GraphQLIndexer,
  DEFAULT_INDEXER_TIMEOUT_MS,
  DEFAULT_INDEXER_MAX_PAGES,
  DEFAULT_SUBSCRIPTION_POLLING_INTERVAL_MS,
  LedgerGapDetector,
  replayEventsFrom,
  DEFAULT_REPLAY_LEDGER_OFFSET,
  DEFAULT_REPLAY_EVENTS_PAGE_SIZE,
  DEFAULT_REPLAY_EVENTS_MAX_PAGES,
  REPLAY_EVENTS_FROM_QUERY,
} from "./indexer.js";
export {
  MockGraphQLIndexer,
  createMockIndexer,
  createMockEventStream,
  createMockEventStreamPage,
  DEFAULT_MOCK_EVENT_LIFECYCLE,
} from "./mock-indexer.js";
export type {
  MockQueryMap,
  MockSubscriptionMap,
  MockIndexerOptions,
  MockStreamEventKind,
  MockEventStreamOptions,
} from "./mock-indexer.js";
export type {
  GraphQLQueryOptions,
  GraphQLSubscriptionOptions,
  IndexerSubscription,
  IndexerConfig,
  IndexerQueryMetric,
  IndexerPage,
  IndexerPageInfo,
  FetchStreamsBySenderOptions,
  StreamsByRecipientOptions,
  StreamStatusFilter,
  ReplayEventsFromOptions,
  ReplayEventsFromResult,
} from "./indexer.js";
export {
  withSignatureTimeout,
  DEFAULT_SIGNATURE_TIMEOUT_MS,
  KeypairSigner,
  LedgerSigner,
  LedgerErrorType,
  LedgerHardwareError,
  normalizeLedgerError,
  classifyLedgerError,
  isDeviceTimeoutError,
  wrapLedgerError,
  wrapDeviceTimeoutError,
  withDeviceDiagnosticHints,
  withDeviceTimeout,
  LEDGER_DEVICE_TIMEOUT_HINT,
  LEDGER_DEVICE_DIAGNOSTIC_HINT,
  PreflightSimulationError,
  PreflightSigner,
  preflightSimulate,
  preflightBeforeSign,
  preflightCheck,
  withPreflightSimulation,
  withSimulationPreflight,
  WebAuthnSigner,
  derToRawSignature,
  checkFreighterConnection,
} from "./signer.js";
export type {
  Signer,
  SignerOptions,
  PreflightSimulationServer,
  PreflightSimulationOptions,
  WebAuthnCredentialDescriptor,
  WebAuthnAssertionResponse,
  WebAuthnAssertionCredential,
  WebAuthnCredentialsContainer,
  WebAuthnCredentialScValKeys,
  WebAuthnSignerOptions,
  FreighterApi,
} from "./signer.js";
export {
  SorobanRpcError,
  ConduitError,
  StreamErrorCode,
  FactoryErrorCode,
  GovernorErrorCode,
  UnsupportedChainError,
  StreamFiNetworkError,
  InsufficientBalanceError,
  RateLimitError,
  RpcServiceUnavailableError,
  IndexerTimeoutError,
  OperationAbortedError,
  StreamNotFoundError,
  AmountExceedsWithdrawableError,
  UnauthorizedStreamActionError,
  InvalidStreamStateError,
  ClawbackNotEnabledError,
  RateExceedsMaxError,
  DurationTooShortError,
  GovernorInvalidParamError,
  BackdatedStreamError,
  ConfirmationTimeoutError,
  SignatureTimeoutError,
  UserCancelledError,
  AlbedoCancelError,
  NetworkMismatchError,
  WalletTimeoutError,
  AlbedoInvalidSignatureError,
  isRecoverableError,
  isRetryableError,
  isRetryableSdkError,
  serializeSdkError,
  StreamFiError,
  IndexerMaxPagesExceededError,
  MissingTrustlineError,
  isConduitError,
  SUPPORTED_NETWORKS,
  CAIP2_TO_NETWORK,
  UNKNOWN_CONTRACT_ERROR_CODE,
  parseContractError,
  ContractError,
  mapHorizonError,
  BadAuthError,
  HorizonTransactionError,
} from "./errors.js";
export type {
  ConduitContract,
  StreamLifecycleState,
  SorobanDiagnosticInfo,
  ContractErrorContext,
  ContractErrorDiagnostic,
  HorizonResultCodes,
} from "./errors.js";
export * from "./types/index.js";
export type {
  BatchGetStreamsOptions,
  GetStreamInfosOptions,
  GetStreamInfosResult,
  GetStreamInfosFailure,
} from "./types/index.js";
export * from "./adapters/index.js";
export * from "./react/index.js";
export {
  FeeEstimator,
  estimateBatchFootprint,
  DEFAULT_CPU_INSTRUCTION_LIMIT,
  DEFAULT_INSTRUCTIONS_PER_BATCH_ITEM,
  DEFAULT_BATCH_FIXED_OVERHEAD_INSTRUCTIONS,
  DEFAULT_BATCH_WARN_THRESHOLD,
  DEFAULT_FEE_MULTIPLIER,
  DEFAULT_FEE_CACHE_TTL_MS,
} from "./fee-estimator.js";
export type {
  FeeEstimatorOptions,
  FeeEstimateOptions,
  FeePriority,
  DynamicFeeOptions,
  BatchFootprintOptions,
  ResourceEstimate,
  FeeBreakdown,
} from "./fee-estimator.js";
export {
  coalesceAsync,
  coalesceInFlight,
  CoalesceQueueFullError,
  AsyncCoalescer,
  createAsyncCoalescer,
} from "./coalesce-async.js";
export type { CoalesceOptions } from "./coalesce-async.js";
export {
  WebSocketRelayer,
  packMessage,
  unpackMessage,
} from "./relayer/WebSocketRelayer.js";
export type {
  WebSocketMessage,
  MessageHandler,
  StateChangeHandler,
  RelayerState,
  RelayerStateTransition,
  QueuedMessage,
  WebSocketRelayerOptions,
} from "./relayer/WebSocketRelayer.js";
export {
  ErrorMapper,
  DEFAULT_ERROR_MESSAGE_TYPE_MAP,
  extractDiagnosticMessage,
  describeContractError,
  humanizeContractRevert,
} from "./relayer/ErrorMapper.js";
export type {
  MappedErrorHandler,
  ErrorMessageTypeMap,
  DescribedContractError,
} from "./relayer/ErrorMapper.js";

// Utils are exported via the /utils subpath export, but also available here
export {
  toStroops,
  parseTokenAmount,
  fromStroops,
  calculateRate,
  calculateYield,
  streamProgress,
  remainingTime,
  estimatedCompletionDate,
  normalizeProgress,
  withdrawableLocal,
  sumWithdrawable,
  streamedTotalLocal,
  sumStreamedTotal,
  bigintSafeStringify,
  timeoutSignal,
  streamStatus,
  formatDuration,
  parseDuration,
  validateAndNormalizeAddress,
  isValidAddress,
  sanitizeStellarAddress,
  formatTokenAmount,
  divWithRounding,
} from "./utils.js";
export type { DivRoundingMode } from "./utils.js";

// Constants
export {
  MIN_STREAM_DURATION_SECONDS,
  NETWORK_NAMES,
  EXPLORER_URLS,
  NETWORK_CONFIG,
  CONTRACT_IDS,
  getContractId,
} from "./constants.js";
export type {
  NetworkType,
  RpcNetworkId,
  RpcNetworkConfig,
  ContractRole,
} from "./constants.js";

export {
  TokenModule,
  DEFAULT_TOKEN_METADATA_CACHE_SIZE,
  formatTokenAmount as formatLocalizedTokenAmount,
  getTrustlineReserveRequirement,
} from "./token.js";
export type { TokenModuleOptions } from "./token.js";

export {
  getEndpointHealth,
  getRelayerHealth,
  recordConnectionResult,
  resetConnectionHealth,
} from "./connection-health.js";
export type {
  ConnectionHealthLevel,
  ConnectionHealthStatus,
  EndpointHealth,
  RelayerHealth,
} from "./connection-health.js";

// RPC server lifecycle
export {
  getServer,
  clearServerCache,
  resolveFee,
  registerRpcEndpointGroup,
  resolveRpcEndpoint,
  getRpcEndpointGroup,
  advanceRpcEndpoint,
  clearRpcFailoverGroups,
} from "./soroban.js";
export { DEFAULT_HORIZON, getAccountWithFallback } from "./soroban.js";
export type { BuildContractCallTxOptions } from "./soroban.js";
export { waitForConfirmation } from "./soroban.js";
export {
  INITIAL_CONFIRMATION_POLL_INTERVAL_MS,
  STEADY_CONFIRMATION_POLL_INTERVAL_MS,
  DEFAULT_CONFIRMATION_POLL_INTERVAL_MS,
  DEFAULT_CONFIRMATION_MAX_ATTEMPTS,
} from "./soroban.js";
export type {
  WaitForConfirmationOptions,
  ConfirmedTransaction,
} from "./soroban.js";
export {
  getTokenDecimals,
  clearTokenDecimalsCache,
  getTokenDecimalsCacheMetrics,
  resetTokenDecimalsCacheMetrics,
  scValToString,
} from "./soroban.js";
export { getLatestLedgerInfo, clearLedgerInfoCache } from "./soroban.js";
export type { LedgerInfo } from "./soroban.js";
export { decodeDiagnosticEvents, submitSignedTransaction } from "./soroban.js";
export type {
  SignedTransactionStatus,
  SignedTransactionResult,
  SubmitSignedTransactionOptions,
} from "./soroban.js";
export {
  validateStreamSchedule,
  scheduleEndTime,
  InvalidScheduleError,
} from "./schedule.js";
export {
  getCircuitState,
  recordSuccess,
  recordFailure,
  resetCircuit,
  getAllCircuitStates,
  onCircuitChange,
  onCircuitStateChange,
  onStateChange,
  subscribeCircuitTransitions,
  onStateTransition,
  getCircuitMetrics,
  getAllCircuitMetrics,
  resetCircuitMetrics,
  type CircuitMetrics,
  type CircuitTransitionListener,
  type CircuitState,
  type CircuitStatus,
} from "./rpc-circuit-state.js";

export {
  formatAddress,
  formatAmount,
  formatTimestamp,
  exportTransactionsToCsv,
  exportTransactionsToJson,
  createTransactionHistoryPager,
  type ExportTransactionsOptions,
  type StreamTransaction,
  type RawTransactionPage,
  type TransactionPageFetcher,
  type TransactionHistoryPage,
  type TransactionHistoryPager,
} from "./dashboard/transaction-history.js";

export { Module36 } from "./module36.js";
export type {
  Module36Config,
  StreamSnapshot,
  StreamDiff,
  Module36Metrics,
} from "./module36.js";
/** Descriptive alias for {@link Module36} (#777). */
export { Module36 as StreamSnapshotDiffer } from "./module36.js";

export { Module26 } from "./module26.js";
export type {
  Module26Config,
  PortfolioStreamItem,
  PortfolioSummary,
  Module26Metrics,
} from "./module26.js";
/** Descriptive alias for {@link Module26} (#777). */
export { Module26 as PortfolioAggregator } from "./module26.js";

export { Module48 } from "./module48.js";
export type {
  Module48Config,
  StreamBatchItem,
  Module48Result,
  Module48Metrics,
} from "./module48.js";
/** Descriptive alias for {@link Module48} (#777). */
export { Module48 as StreamBatchProcessor } from "./module48.js";

export { Module49 } from "./module49.js";
export type {
  Module49Config,
  StreamBatchItem49,
  Module49Result,
  Module49Metrics,
} from "./module49.js";
/** Descriptive alias for {@link Module49} (#777). */
export { Module49 as StreamAnalyticsEngine } from "./module49.js";

export { Module44 } from "./module44.js";
export type {
  Module44Config,
  StreamRiskItem,
  LiquidityRiskLevel,
  StreamRiskAssessment,
  Module44Metrics,
} from "./module44.js";
/** Descriptive alias for {@link Module44} (#777). */
export { Module44 as StreamRiskAssessor } from "./module44.js";

export { FactoryModule } from "./factory.js";
export type {
  FactoryStreamListResult,
  StreamAddressesOptions,
  PaginatedStreamIdsResult,
} from "./factory.js";
export {
  GovernorModule,
  ProposalState,
  parseProposalState,
  formatProposalState,
  VoteType,
  isVotingActive,
} from "./governor.js";
export type {
  StreamEvent,
  StreamEventMap,
  StreamHistoryEntry,
  StreamHistoryPage,
  StreamHistoryOptions,
  CliffReachedListenerOptions,
  ReplayEventsOptions,
  ReplayEventsResult,
} from "./events.js";
export {
  subscribeToStream,
  subscribeToStreams,
  getStreamHistory,
  parseStreamEvent,
  decodeProtocolEvent,
  iterateEvents,
  replayEvents,
  filterStreamEvents,
  matchesStreamEventFilter,
  createRecipientEventFilter,
  filterCliffReachedEvents,
  StreamEventFilterBuilder,
} from "./events.js";
export type {
  StreamEventFilter,
  BuiltEventFilter,
} from "./events.js";
export type {
  IterateEventsOptions,
  ProtocolEvent,
  ProtocolStreamEvent,
  ProtocolFactoryEvent,
  ProtocolVaultEvent,
  ProtocolGovernorEvent,
  ProtocolUnknownEvent,
} from "./events.js";
export type {
  GovernorProposal,
  ExecuteProposalResult,
  ExecuteProposalsOptions,
  ProposalDetails,
  ProposalExecutionStatus,
} from "./governor.js";
// Progress reporting, latency percentiles and bounded memoization (additive helpers)
export {
  BatchTx,
  processBatch,
  chunkItems,
  DEFAULT_CHUNK_SIZE,
} from "./batch-tx.js";
export type {
  BatchProgress,
  BatchItemError,
  BatchTxResult,
  BatchTxOptions,
} from "./batch-tx.js";
export { ConnectionHealthMonitor, percentile } from "./connection-health.js";
export type {
  LatencyPercentiles,
  ConnectionHealthOptions,
} from "./connection-health.js";
export type {
  LedgerFeeStats,
  LedgerUtilizationStats,
  CongestionOptions,
} from "./fee-estimator.js";
export {
  LruMemoCache,
  serializeCache,
  hydrateCache,
} from "./lru-memo-cache.js";
export type {
  LruMemoCacheOptions,
  CacheStats,
  MemoCacheMetrics,
  SerializedCache,
  SerializedCacheEntry,
} from "./lru-memo-cache.js";
export {
  streamAddressLedgerKey,
  contractInstanceLedgerKey,
  streamIdFromAddressLedgerKey,
  contractIdFromInstanceLedgerKey,
  instanceConfigValue,
} from "./ledger-keys.js";
export {
  AddressValidationError,
  AmountValidationError,
  TimestampRangeValidationError,
  validateStellarAccountAddress,
  validateStellarContractId,
  validateStellarAddress,
  validatePositiveAmount,
  validateTimestampRange,
} from "./validation.js";
export type { TimestampRangeInput } from "./validation.js";
