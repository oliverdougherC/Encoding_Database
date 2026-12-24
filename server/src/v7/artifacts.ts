import express, { Router } from 'express';
import crypto from 'node:crypto';
import { Transform, Writable } from 'node:stream';
import { pipeline as pipelineAsync } from 'node:stream/promises';
import { runNativeProcess, nativeProcessSignal, stopNativeProcesses } from './nativeProcess.js';
import { loadActiveRecommendationContextIdentity, loadRecommendationEvidencePolicyForContext } from './recommendationPolicy.js';
import { installedWorkerProvenance } from './workerProvenance.js';
import { MEASUREMENT_GROUP_STATE_VERSION, CANONICAL_MEASUREMENT_RULES, parseMeasurementGroupReceipt, receiptFromRun, receiptWallTimesEqual, receiptsEquivalent, createMeasurementGroupVerifier, loadMeasurementGroupEligibility, type MeasurementGroupEligibility, type MeasurementGroupReceipt } from './measurementGroup.js';
import { applyEffectiveReview } from './reviews.js';
import { requireOperator, operatorIdentity } from './operatorAuth.js';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, copyFile, mkdir, mkdtemp, opendir, readFile, rename, rm, stat, statfs } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { Prisma, type PrismaClient } from '@prisma/client';
import { prisma } from '../db.js';
import {
  buildAuthoritativeQualityAnalysisRecord,
  resolveQualityAnalysisExecutionPlan,
  VMAF_MODEL_FILENAME,
  VMAF_MODEL_SHA256,
} from '../qualityAnalysis.js';
import {
  persistDerivedResultAggregate,
} from './aggregation.js';
import {
  buildEnvironmentFingerprint,
  buildRecipeFingerprint,
  canonicalJsonString,
  type EnvironmentIdentityInput,
  type JsonValue,
  type RecipeIdentityInput,
} from './persistence.js';
import {
  buildSuiteTestClipRecordInput,
  loadAuthoritativeSuiteManifest,
  parseSuiteManifest,
  type SuiteTestClipRecordInput,
  type SuiteV1Manifest,
  SUITE_V1_MANIFEST_PATH,
  SUITE_V1_VERSION,
} from './suite.js';
import {
  normalizeDecodeBenchmark,
  normalizeEnergyDomains,
  type DecodeBenchmarkInput,
  type EnergyDomainInput,
} from './telemetry.js';
import {
  persistGeneralDerivedResultFromWorkloadEvidence,
} from './referenceContext.js';

const execFileAsync = runNativeProcess;

export const ARTIFACT_PIPELINE_VERSION = 'encodingdb-artifact-pipeline/v1' as const;
export const DEFAULT_ANALYZER_VERSION = 'authoritative-analysis/v2' as const;
export const SERVER_CANONICAL_PROTOCOL_VERSION = '7.1' as const;
export const SERVER_CANONICAL_MINIMUM_CLIENT_VERSION = 'client/0.3.0' as const;
export const SERVER_ENCODE_TIMER_BOUNDARY = 'ffmpeg-process-v1' as const;
export const SERVER_CANONICAL_RECIPE_RULES = {
  artifactUploadRequired: true,
  warmupRuns: 1,
  ...CANONICAL_MEASUREMENT_RULES,
} as const;
export const SERVER_CANONICAL_OUTPUT_RULES = {
  singleVideoStream: true,
  noAudio: true,
} as const;

export type ArtifactRoleValue = 'ENCODED' | 'METADATA' | 'TELEMETRY' | 'LOG' | 'ANALYSIS_REPORT';
export type ArtifactStorageStateValue = 'PENDING' | 'UPLOADED' | 'VERIFIED' | 'RETAINED' | 'REJECTED' | 'DELETED';
export type BenchmarkRunStatusValue = 'PENDING' | 'ACCEPTED' | 'REJECTED' | 'SUSPECT' | 'INVALID';
export type QualityAnalysisStatusValue = 'PENDING' | 'COMPLETE' | 'SUSPECT' | 'REJECTED' | 'FAILED';

type JsonObject = Record<string, unknown>;

export interface StoredBenchmarkProtocol {
  id: string;
  protocolVersion: string;
  sourceSuiteVersion: string;
  minimumClientVersion: string;
  metricWorkerVersion: string;
  canonicalRecipeRules: unknown;
  canonicalOutputRules: unknown;
  state?: string;
}

export interface StoredTestClip {
  id: string;
  workloadId: string;
  displayName: string;
  sourceProvenance: unknown;
  sha256: string;
  byteSize: number;
  exactFrameCount: number;
  exactDurationSeconds: number;
  frameRateNumerator: number;
  frameRateDenominator: number;
  width: number;
  height: number;
  pixelFormat: string;
  bitDepth: number;
  chromaSubsampling: string;
  colorPrimaries?: string | null;
  transferCharacteristics?: string | null;
  matrixCoefficients?: string | null;
  colorRange?: string | null;
}

export interface StoredRecipe {
  id: string;
  fingerprint: string;
  canonicalJson: unknown;
  codecFamily: string;
  encoderImplementation: string;
  pixelFormat: string;
  bitDepth: number;
  chromaSubsampling: string;
  containerFormat: string | null;
  videoCodecTag: string | null;
  profile: string | null;
  level: string | null;
  gopSize: number | null;
  keyframeInterval: number | null;
  requestedGopFrames?: number | null;
  bFrames: number | null;
  frameReordering: boolean | null;
}

export interface StoredEnvironment {
  id: string;
  fingerprint: string;
  canonicalJson: unknown;
  clientVersion?: string;
  ffmpegVersion: string;
}

export interface StoredBenchmarkRun {
  id: string;
  benchmarkProtocolId: string;
  testClipId: string;
  workloadId: string;
  recipeId: string;
  environmentId: string;
  payloadHash: string;
  inputHash: string | null;
  physicalSourceId?: string | null;
  encodeTimerBoundary?: string | null;
  campaignId: string | null;
  repetitionGroupId: string | null;
  repetitionIndex: number | null;
  encodeWallTimeMs: number | null;
  encodeFps: number | null;
  sourceFps: number | null;
  realTimeRatio: number | null;
  sourceFrameCount: number | null;
  encodedFrameCount: number | null;
  telemetry: unknown;
  telemetrySources: unknown;
  telemetryMissing: unknown;
  energyDomains: unknown;
  decodeBenchmark: unknown;
  preRunEnvironmentCheck: unknown;
  ffmpegProgressTelemetry: unknown;
  clientQualityDebug: unknown;
  status: BenchmarkRunStatusValue;
  statusReason: string | null;
  benchmarkProtocol: StoredBenchmarkProtocol;
  testClip: StoredTestClip;
  recipe: StoredRecipe;
  environment: StoredEnvironment;
}

export interface StoredArtifact {
  id: string;
  benchmarkRunId: string;
  role: ArtifactRoleValue;
  sha256: string | null;
  byteSize: number | null;
  storageState: ArtifactStorageStateValue;
  storageProvider: string | null;
  storageBucket: string | null;
  storageKey: string | null;
  storageUrl: string | null;
  mediaContainer: string | null;
  stateReason: string | null;
  stateDetails: unknown;
  uploadedAt: Date | null;
  verifiedAt: Date | null;
  retainedAt: Date | null;
  deletedAt: Date | null;
}

export interface StoredQualityAnalysis {
  id: string;
  benchmarkRunId: string;
  artifactId: string | null;
  status: QualityAnalysisStatusValue;
  metricModelId: string;
  qualityContextId: string | null;
  analysisWorkerVersion: string;
  analysisProvenance: unknown;
  vmafMean: number | null;
  vmafMedian: number | null;
  vmafP1: number | null;
  vmafP5: number | null;
  vmafMin: number | null;
  vmafMax: number | null;
  vmafStdDev: number | null;
  vmafHarmonicMean: number | null;
  worstFrameIndex: number | null;
  worstFrameTimestampMs: number | null;
  belowThresholdFractions: unknown;
  vmafDistribution: unknown;
  xpsnr: number | null;
  ssim: number | null;
  psnr: number | null;
  videoBitrateBps: number | null;
  videoPayloadBytes: number | null;
  videoPacketCount: number | null;
  measuredDurationSeconds: number | null;
  bitrateMethod: string | null;
  containerBitrateBps: number | null;
  fileSizeBytes: number | null;
  attemptCount: number;
  maxAttempts: number;
  nextRetryAt: Date | null;
  leaseToken: string | null;
  leaseExpiresAt: Date | null;
  startedAt: Date | null;
  completedAt: Date | null;
  lastError: string | null;
  lastErrorAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface RunArtifactBundle {
  measurementGroup?: MeasurementGroupEligibility;
  run: StoredBenchmarkRun;
  artifact: StoredArtifact;
  qualityAnalyses: StoredQualityAnalysis[];
}

export interface AdmissionBudget {
  maxPendingArtifacts: number; maxPendingAnalyses: number; storageQuotaBytes: number | null;
  availableBytes: number | null; storageReserveBytes: number; reservationMs: number;
}
export interface CreateRunInput {
  admission?: AdmissionBudget;
  benchmarkProtocolId: string;
  testClipId: string;
  workloadId: string;
  recipeId: string;
  environmentId: string;
  payloadHash: string;
  inputHash?: string | null;
  physicalSourceId?: string | null;
  encodeTimerBoundary?: string | null;
  campaignId?: string | null;
  repetitionGroupId?: string | null;
  repetitionIndex?: number | null;
  encodeWallTimeMs?: number | null;
  encodeFps?: number | null;
  sourceFps?: number | null;
  realTimeRatio?: number | null;
  sourceFrameCount?: number | null;
  encodedFrameCount?: number | null;
  telemetry?: unknown;
  telemetrySources?: unknown;
  telemetryMissing?: unknown;
  energyDomains?: unknown;
  decodeBenchmark?: unknown;
  preRunEnvironmentCheck?: unknown;
  ffmpegProgressTelemetry?: unknown;
  clientQualityDebug?: unknown;
  artifact: {
    role: ArtifactRoleValue;
    sha256: string;
    byteSize: number;
    mediaContainer?: string | null;
  };
}

export interface BenchmarkProtocolBootstrapInput {
  protocolVersion: string;
  sourceSuiteVersion: string;
  minimumClientVersion: string;
  canonicalRecipeRules: unknown;
  canonicalOutputRules: unknown;
  metricWorkerVersion: string;
}

export interface TestClipBootstrapInput {
  suiteId: string;
  suiteVersion: string;
  clipKey?: string | null;
  sha256?: string | null;
  workloadId?: string | null;
}

export interface RecipeBootstrapInput {
  fingerprint: string;
  canonicalJson?: unknown;
  identity: unknown;
}

export interface EnvironmentBootstrapInput {
  fingerprint: string;
  canonicalJson?: unknown;
  identity: unknown;
}

export interface CreateRunRequestInput {
  measurementGroup?: unknown;
  benchmarkProtocol: BenchmarkProtocolBootstrapInput;
  testClip: TestClipBootstrapInput;
  recipe: RecipeBootstrapInput;
  environment: EnvironmentBootstrapInput;
  payloadHash: string;
  workloadId?: string | null;
  expectedMetricModelId?: string | null;
  inputHash?: string | null;
  physicalSourceId?: string | null;
  encodeTimerBoundary?: string | null;
  campaignId?: string | null;
  repetitionGroupId?: string | null;
  repetitionIndex?: number | null;
  encodeWallTimeMs?: number | null;
  encodeFps?: number | null;
  sourceFps?: number | null;
  realTimeRatio?: number | null;
  sourceFrameCount?: number | null;
  encodedFrameCount?: number | null;
  telemetry?: unknown;
  telemetrySources?: unknown;
  telemetryMissing?: unknown;
  energyDomains?: unknown;
  decodeBenchmark?: unknown;
  preRunEnvironmentCheck?: unknown;
  ffmpegProgressTelemetry?: unknown;
  clientQualityDebug?: unknown;
  artifact: {
    role: ArtifactRoleValue;
    sha256: string;
    byteSize: number;
    mediaContainer?: string | null;
  };
}

export interface AuthoritativeAnalysisResult {
  metricModelId: string;
  qualityContextId: string | null;
  analysisWorkerVersion: string;
  analysisStatus: QualityAnalysisStatusValue;
  analysisProvenance: JsonObject;
  vmafMean: number | null;
  vmafMedian: number | null;
  vmafP1: number | null;
  vmafP5: number | null;
  vmafMin: number | null;
  vmafMax: number | null;
  vmafStdDev: number | null;
  vmafHarmonicMean: number | null;
  worstFrameIndex: number | null;
  worstFrameTimestampMs: number | null;
  belowThresholdFractions: unknown;
  vmafDistribution: unknown;
  xpsnr: number | null;
  ssim: number | null;
  psnr: number | null;
  videoBitrateBps: number | null;
  videoPayloadBytes: number | null;
  videoPacketCount: number | null;
  measuredDurationSeconds: number | null;
  bitrateMethod: string | null;
  containerBitrateBps: number | null;
  fileSizeBytes: number | null;
  runStatus: BenchmarkRunStatusValue;
  runStatusReason: string | null;
  artifactState: ArtifactStorageStateValue;
  artifactStateReason?: string | null;
  artifactStateDetails?: JsonObject | null;
}

export interface AnalyzeArtifactInput {
  bundle: RunArtifactBundle;
  artifactPath: string;
  requestedAnalysisWorkerVersion?: string | null;
  requestedMetricModelId?: string | null | undefined;
}

export interface ArtifactAnalyzer {
  analyze(input: AnalyzeArtifactInput): Promise<AuthoritativeAnalysisResult>;
}

export interface ArtifactPipelinePersistence {
  withRunCreationTransaction?<T>(work: (persistence: ArtifactPipelinePersistence) => Promise<T>): Promise<T>;
  getCompatibilityProtocols?(): Promise<StoredBenchmarkProtocol[]>;
  resolveOrBootstrapBenchmarkProtocol(input: BenchmarkProtocolBootstrapInput): Promise<StoredBenchmarkProtocol>;
  upsertCanonicalTestClip(input: SuiteTestClipRecordInput): Promise<StoredTestClip>;
  resolveOrBootstrapRecipe(input: RecipeBootstrapInput): Promise<StoredRecipe>;
  resolveOrBootstrapEnvironment(input: EnvironmentBootstrapInput): Promise<StoredEnvironment>;
  reserveUpload?(artifactId: string, budget: AdmissionBudget): Promise<void>;
  claimUploadSlot?(artifactId: string, token: string, deadline: Date, maximum: number): Promise<Date | null>;
  releaseUploadSlot?(artifactId: string, token: string): Promise<void>;
  createOrFetchRun(input: CreateRunInput): Promise<{ bundle: RunArtifactBundle; created: boolean }>;
  getRunArtifact(benchmarkRunId: string, role: ArtifactRoleValue): Promise<RunArtifactBundle | null>;
  getArtifactBySha256(sha256: string): Promise<StoredArtifact | null>;
  markArtifactUploaded(input: {
    artifactId: string;
    uploadLeaseToken?: string;
    sha256: string;
    byteSize: number;
    mediaContainer: string | null;
    storageProvider: string;
    storageBucket: string | null;
    storageKey: string;
    storageUrl: string;
    stateDetails?: JsonObject;
  }): Promise<RunArtifactBundle>;
  markArtifactState(input: {
    artifactId: string;
    uploadLeaseToken?: string;
    storageState: ArtifactStorageStateValue;
    stateReason?: string | null;
    stateDetails?: JsonObject | null;
  }): Promise<RunArtifactBundle>;
  requeueRejectedArtifact(input: {
    artifactId: string;
    operator: string;
    reason: string;
  }): Promise<RunArtifactBundle>;
  getQualityAnalysis(
    benchmarkRunId: string,
    metricModelId: string,
    analysisWorkerVersion: string,
  ): Promise<StoredQualityAnalysis | null>;
  ensureQualityAnalysisQueued(input: {
    benchmarkRunId: string;
    artifactId: string;
    metricModelId: string;
    analysisWorkerVersion: string;
    maxAttempts: number;
    maxPendingAnalyses?: number;
    operatorAudit?: { operator: string; reason: string };
  }): Promise<RunArtifactBundle>;
  claimNextQueuedQualityAnalysis(input: {
    leaseToken: string;
    leaseExpiresAt: Date;
    now: Date;
  }): Promise<{ bundle: RunArtifactBundle; analysis: StoredQualityAnalysis } | null>;
  listUnanalyzedUploads?(): Promise<RunArtifactBundle[]>;
  renewAnalysisLease?(analysisId: string, token: string, deadline: Date): Promise<boolean>;
  retryDerivedRecomputes?(callback: (payload: DerivedRecomputeHookPayload) => Promise<void> | void): Promise<void>;
  completeDerivedRecompute?(analysisId: string, observedUpdatedAt: Date, error?: string): Promise<void>;
  markQualityAnalysisRetry(input: {
    analysisId: string;
    leaseToken?: string | null;
    artifactId: string;
    benchmarkRunId: string;
    nextRetryAt: Date;
    errorMessage: string;
  }): Promise<RunArtifactBundle>;
  markQualityAnalysisFailed(input: {
    analysisId: string;
    leaseToken?: string | null;
    artifactId: string;
    benchmarkRunId: string;
    errorMessage: string;
  }): Promise<RunArtifactBundle>;
  countArtifactsByStates(states: ReadonlyArray<ArtifactStorageStateValue>): Promise<number>;
  countQualityAnalysesByStatuses(statuses: ReadonlyArray<QualityAnalysisStatusValue>): Promise<number>;
  sumArtifactBytesByStates(states: ReadonlyArray<ArtifactStorageStateValue>): Promise<number>;
  saveAuthoritativeAnalysis(input: {
    benchmarkRunId: string;
    artifactId: string;
    analysisId: string;
    leaseToken?: string | null;
    result: AuthoritativeAnalysisResult;
  }): Promise<RunArtifactBundle>;
}

export interface DerivedRecomputeHookPayload {
  benchmarkRunId: string;
  artifactId: string;
  metricModelId: string;
  analysisWorkerVersion: string;
}

export interface ArtifactStorageConfig {
  rootDir: string;
  provider: string;
  bucket: string | null;
}

export interface ArtifactPipelineConfig {
  uploadTokenSecret: string;
  uploadTokenTtlMs: number;
  maxArtifactBytes: number;
  allowedMimeTypes: ReadonlySet<string>;
  authRateLimitWindowMs: number;
  authRateLimitMax: number;
  uploadRateLimitWindowMs: number;
  uploadRateLimitMax: number;
  maxConcurrentUploads: number;
  maxPendingArtifacts: number;
  maxPendingAnalyses: number;
  storage: ArtifactStorageConfig;
  storageQuotaBytes: number | null;
  storageReserveBytes: number;
  analyzerVersion: string;
  autoAnalyzeOnUpload: boolean;
  validateMediaBeforePublish: boolean;
  analysisPollIntervalMs: number;
  analysisLeaseMs: number;
  analysisRetryBackoffMs: number;
  analysisMaxAttempts: number;
  analysisMaxConcurrent: number;
}

export interface ArtifactPipelineOptions {
  persistence?: ArtifactPipelinePersistence;
  analyzer?: ArtifactAnalyzer;
  config?: Partial<ArtifactPipelineConfig>;
  suiteManifest?: SuiteV1Manifest | unknown;
  onDerivedRecompute?: (payload: DerivedRecomputeHookPayload) => Promise<void> | void;
}

const VALID_ARTIFACT_ROLE_VALUES = ['ENCODED', 'METADATA', 'TELEMETRY', 'LOG', 'ANALYSIS_REPORT'] as const;
const BENCHMARK_PROTOCOL_BOOTSTRAP_SCHEMA = z.object({
  protocolVersion: z.string().min(1).max(100),
  sourceSuiteVersion: z.string().min(1).max(100),
  minimumClientVersion: z.string().min(1).max(100),
  canonicalRecipeRules: z.unknown(),
  canonicalOutputRules: z.unknown(),
  metricWorkerVersion: z.string().min(1).max(200),
}).strict();

const TEST_CLIP_BOOTSTRAP_SCHEMA = z.object({
  suiteId: z.string().min(1).max(100),
  suiteVersion: z.string().min(1).max(100),
  clipKey: z.string().min(1).max(200).optional().nullable(),
  sha256: z.string().length(64).regex(/^[0-9a-f]+$/).optional().nullable(),
  workloadId: z.string().min(1).max(200).optional().nullable(),
}).strict().superRefine((value, ctx) => {
  if (!value.clipKey && !value.sha256) {
    ctx.addIssue({
      code: 'custom',
      path: ['clipKey'],
      message: 'clipKey or sha256 is required',
    });
  }
});

const RECIPE_BOOTSTRAP_SCHEMA = z.object({
  fingerprint: z.string().length(64).regex(/^[0-9a-f]+$/),
  canonicalJson: z.unknown().optional(),
  identity: z.unknown(),
}).strict();

const ENVIRONMENT_BOOTSTRAP_SCHEMA = z.object({
  fingerprint: z.string().length(64).regex(/^[0-9a-f]+$/),
  canonicalJson: z.unknown().optional(),
  identity: z.unknown(),
}).strict();

const RUN_CREATE_SCHEMA = z.object({
  benchmarkProtocol: BENCHMARK_PROTOCOL_BOOTSTRAP_SCHEMA,
  testClip: TEST_CLIP_BOOTSTRAP_SCHEMA,
  recipe: RECIPE_BOOTSTRAP_SCHEMA,
  environment: ENVIRONMENT_BOOTSTRAP_SCHEMA,
  payloadHash: z.string().length(64).regex(/^[0-9a-f]+$/),
  workloadId: z.string().min(1).max(200).optional().nullable(),
  expectedMetricModelId: z.string().min(1).max(200).optional().nullable(),
  inputHash: z.string().length(64).regex(/^[0-9a-f]+$/).optional().nullable(),
  physicalSourceId: z.string().min(16).max(200),
  encodeTimerBoundary: z.literal(SERVER_ENCODE_TIMER_BOUNDARY),
  campaignId: z.string().max(200).optional().nullable(),
  repetitionGroupId: z.string().max(200).optional().nullable(),
  repetitionIndex: z.number().int().min(0).optional().nullable(),
  encodeWallTimeMs: z.number().positive().max(86_400_000).optional().nullable(),
  encodeFps: z.number().positive().optional().nullable(),
  sourceFps: z.number().positive().optional().nullable(),
  realTimeRatio: z.number().positive().optional().nullable(),
  sourceFrameCount: z.number().int().min(0).optional().nullable(),
  encodedFrameCount: z.number().int().min(0).optional().nullable(),
  telemetry: z.unknown().optional(),
  telemetrySources: z.unknown().optional(),
  telemetryMissing: z.unknown().optional(),
  energyDomains: z.array(z.unknown()).optional().nullable(),
  decodeBenchmark: z.unknown().optional().nullable(),
  preRunEnvironmentCheck: z.unknown().optional(),
  measurementGroup: z.unknown().optional(),
  ffmpegProgressTelemetry: z.unknown().optional(),
  clientQualityDebug: z.unknown().optional(),
  artifact: z.object({
    role: z.enum(VALID_ARTIFACT_ROLE_VALUES).default('ENCODED'),
    sha256: z.string().length(64).regex(/^[0-9a-f]+$/),
    byteSize: z.number().int().positive(),
    mediaContainer: z.string().max(64).optional().nullable(),
  }).strict(),
}).strict();

const UPLOAD_AUTH_SCHEMA = z.object({
  sha256: z.string().length(64).regex(/^[0-9a-f]+$/),
  byteSize: z.number().int().positive(),
  contentType: z.string().max(200).optional().nullable(),
}).strict();

const REANALYZE_SCHEMA = z.object({
  reason: z.string().trim().min(8).max(2000),
  analysisWorkerVersion: z.string().min(1).max(200).optional().nullable(),
  metricModelId: z.string().min(1).max(200).optional().nullable(),
}).strict();

const REQUEUE_SCHEMA = z.object({
  reason: z.string().trim().min(8).max(2000),
}).strict();

const DEFAULT_ALLOWED_MIME_TYPES = new Set(['video/mp4', 'video/x-matroska', 'application/octet-stream']);

const defaultStorageRoot = path.resolve(process.cwd(), '.artifacts');

function buildDefaultConfig(): ArtifactPipelineConfig {
  const storageQuotaBytes = Number(process.env.ARTIFACT_STORAGE_QUOTA_BYTES || 0);
  return {
    uploadTokenSecret: process.env.ARTIFACT_UPLOAD_SECRET || 'encodingdb-artifact-secret-dev-only',
    uploadTokenTtlMs: Number(process.env.ARTIFACT_UPLOAD_TTL_MS || 15 * 60 * 1000),
    maxArtifactBytes: Number(process.env.ARTIFACT_MAX_BYTES || 2 * 1024 * 1024 * 1024),
    allowedMimeTypes: DEFAULT_ALLOWED_MIME_TYPES,
    authRateLimitWindowMs: Number(process.env.ARTIFACT_AUTH_RATE_WINDOW_MS || 60_000),
    authRateLimitMax: Number(process.env.ARTIFACT_AUTH_RATE_MAX || 30),
    uploadRateLimitWindowMs: Number(process.env.ARTIFACT_UPLOAD_RATE_WINDOW_MS || 60_000),
    uploadRateLimitMax: Number(process.env.ARTIFACT_UPLOAD_RATE_MAX || 20),
    maxConcurrentUploads: Number(process.env.ARTIFACT_UPLOAD_CONCURRENCY_MAX || 4),
    maxPendingArtifacts: Number(process.env.ARTIFACT_PENDING_UPLOAD_MAX || 500),
    maxPendingAnalyses: Number(process.env.ARTIFACT_PENDING_ANALYSIS_MAX || 500),
    storage: {
      rootDir: path.resolve(process.env.ARTIFACT_STORAGE_ROOT || defaultStorageRoot),
      provider: 'localfs',
      bucket: null,
    },
    storageQuotaBytes: storageQuotaBytes === 0 ? null : storageQuotaBytes,
    storageReserveBytes: Number(process.env.ARTIFACT_STORAGE_RESERVE_BYTES || 512 * 1024 * 1024),
    analyzerVersion: process.env.ARTIFACT_ANALYZER_VERSION || DEFAULT_ANALYZER_VERSION,
    autoAnalyzeOnUpload: String(process.env.ARTIFACT_AUTO_ANALYZE || '1') !== '0',
    validateMediaBeforePublish: String(process.env.ARTIFACT_VALIDATE_MEDIA_BEFORE_PUBLISH || '1') !== '0',
    analysisPollIntervalMs: Number(process.env.ARTIFACT_ANALYSIS_POLL_MS || 1_000),
    analysisLeaseMs: Number(process.env.ARTIFACT_ANALYSIS_LEASE_MS || 5 * 60 * 1000),
    analysisRetryBackoffMs: Number(process.env.ARTIFACT_ANALYSIS_RETRY_BACKOFF_MS || 5_000),
    analysisMaxAttempts: Number(process.env.ARTIFACT_ANALYSIS_MAX_ATTEMPTS || 3),
    analysisMaxConcurrent: Number(process.env.ARTIFACT_ANALYSIS_CONCURRENCY_MAX || 2),
  };
}

export function mergeArtifactPipelineConfig(overrides: Partial<ArtifactPipelineConfig> | undefined): ArtifactPipelineConfig {
  const base = buildDefaultConfig();
  return validateArtifactPipelineConfig({
    ...base,
    ...overrides,
    allowedMimeTypes: overrides?.allowedMimeTypes ?? base.allowedMimeTypes,
    storage: {
      ...base.storage,
      ...(overrides?.storage ?? {}),
    },
  });
}

function validateArtifactPipelineConfig(config: ArtifactPipelineConfig): ArtifactPipelineConfig {
  if (!config.uploadTokenSecret?.trim()) throw new Error('ARTIFACT_UPLOAD_SECRET must not be empty');
  if (process.env.NODE_ENV === 'production') {
    const secret = config.uploadTokenSecret.trim();
    if (secret.length < 32 || /(change[_-]?me|replace[_-]?me|dev-only|placeholder|example\.(com|invalid)|localhost)/i.test(secret)) {
      throw new Error('ARTIFACT_UPLOAD_SECRET must be a non-placeholder value of at least 32 characters in production');
    }
    if (config.storageQuotaBytes == null) throw new Error('storageQuotaBytes must be bounded in production');
    if (config.validateMediaBeforePublish !== true) throw new Error('validateMediaBeforePublish must be enabled in production');
  }
  for (const key of ['uploadTokenTtlMs', 'maxArtifactBytes', 'authRateLimitWindowMs', 'authRateLimitMax',
    'uploadRateLimitWindowMs', 'uploadRateLimitMax', 'maxConcurrentUploads', 'maxPendingArtifacts',
    'maxPendingAnalyses', 'analysisPollIntervalMs', 'analysisLeaseMs', 'analysisMaxAttempts', 'analysisMaxConcurrent'] as const) {
    if (!Number.isSafeInteger(config[key]) || config[key] < 1) throw new Error(`${key} must be a positive safe integer`);
  }
  for (const key of ['storageReserveBytes', 'analysisRetryBackoffMs'] as const) {
    if (!Number.isSafeInteger(config[key]) || config[key] < 0) throw new Error(`${key} must be a non-negative safe integer`);
  }
  if (config.storageQuotaBytes != null && (!Number.isSafeInteger(config.storageQuotaBytes) || config.storageQuotaBytes < 1)) {
    throw new Error('storageQuotaBytes must be a positive safe integer or null outside production');
  }
  // Node clamps overflowing timer delays to 1 ms, which defeats polling and
  // lease/retry budgets instead of making them more conservative.
  for (const key of ['analysisPollIntervalMs', 'analysisLeaseMs', 'analysisRetryBackoffMs'] as const) {
    if (config[key] > 2_147_483_647) throw new Error(`${key} exceeds the supported timer delay`);
  }
  for (const [key, fallback] of Object.entries({ ARTIFACT_UPLOAD_DEADLINE_MS: 300_000,
    ARTIFACT_NATIVE_TIMEOUT_MS: 300_000, ARTIFACT_PROBE_TIMEOUT_MS: 60_000, ARTIFACT_RESERVATION_MS: 900_000 })) {
    const value = Number(process.env[key] ?? fallback);
    if (!Number.isSafeInteger(value) || value < 1 || value > 86_400_000) throw new Error(`${key} must be within 1 ms and 24 hours`);
  }
  return config;
}

function normalizeVersionSegment(value: string): string | number {
  return /^\d+$/.test(value) ? Number(value) : value.toLowerCase();
}

function splitVersionLike(value: string): Array<string | number> {
  return value
    .split(/[^0-9a-zA-Z]+/)
    .map((segment) => segment.trim())
    .filter(Boolean)
    .map(normalizeVersionSegment);
}

function compareVersionLike(leftRaw: string, rightRaw: string): number {
  const left = splitVersionLike(leftRaw);
  const right = splitVersionLike(rightRaw);
  const max = Math.max(left.length, right.length);
  for (let index = 0; index < max; index += 1) {
    const leftValue = left[index] ?? 0;
    const rightValue = right[index] ?? 0;
    if (leftValue === rightValue) continue;
    if (typeof leftValue === 'number' && typeof rightValue === 'number') {
      return leftValue < rightValue ? -1 : 1;
    }
    return String(leftValue).localeCompare(String(rightValue), undefined, { numeric: true, sensitivity: 'base' });
  }
  return 0;
}

function toCanonicalJsonString(value: unknown, fieldName: string): string {
  try {
    return canonicalJsonString(value as JsonValue);
  } catch (error) {
    throw new HttpError(400, `${fieldName} must be canonicalizable JSON: ${normalizeError(error)}`);
  }
}

function assertCanonicalJsonMatch(expected: string, provided: unknown, fieldName: string): void {
  if (provided === undefined) return;
  const candidate = toCanonicalJsonString(provided, fieldName);
  if (candidate !== expected) {
    throw new HttpError(409, `${fieldName} does not match the canonical normalized identity JSON`);
  }
}

function asRecipeIdentityInput(value: unknown): RecipeIdentityInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'recipe.identity must be an object');
  }
  return value as RecipeIdentityInput;
}

function asEnvironmentIdentityInput(value: unknown): EnvironmentIdentityInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'environment.identity must be an object');
  }
  return value as EnvironmentIdentityInput;
}

function assertClientVersionMeetsMinimum(actual: string, minimum: string): void {
  if (compareVersionLike(actual, minimum) < 0) {
    throw new HttpError(409, `Client version ${actual} is below canonical minimum ${minimum}`);
  }
}

function assertMetricModelCompatibility(expectedMetricModelId: string | null | undefined, testClip: StoredTestClip): void {
  if (!expectedMetricModelId) return;
  const source = {
    width: testClip.width,
    height: testClip.height,
    frameRate: testClip.frameRateNumerator / testClip.frameRateDenominator,
    dynamicRange: 'sdr' as const,
  };
  const modelPath = fileURLToPath(new URL(`../../resources/vmaf/${VMAF_MODEL_FILENAME}`, import.meta.url));
  const resolvedMetricModelId = resolveQualityAnalysisExecutionPlan(source, modelPath).metricModelId;
  if (expectedMetricModelId !== resolvedMetricModelId) {
    throw new HttpError(409, `Expected metric model ${expectedMetricModelId} is incompatible with canonical workload model ${resolvedMetricModelId}`);
  }
}

function toPrismaRateControlMode(mode: string): string {
  return mode.toUpperCase();
}

function assertCanonicalProtocolRules(
  input: BenchmarkProtocolBootstrapInput,
  suiteVersion: string,
): BenchmarkProtocolBootstrapInput {
  if (input.protocolVersion !== SERVER_CANONICAL_PROTOCOL_VERSION) {
    throw new HttpError(409, `Server canonical protocolVersion is ${SERVER_CANONICAL_PROTOCOL_VERSION}; client declared ${input.protocolVersion}`);
  }
  if (input.sourceSuiteVersion !== suiteVersion || input.sourceSuiteVersion !== SUITE_V1_VERSION) {
    throw new HttpError(409, `Server canonical sourceSuiteVersion is ${suiteVersion}; client declared ${input.sourceSuiteVersion}`);
  }
  if (input.metricWorkerVersion !== DEFAULT_ANALYZER_VERSION) {
    throw new HttpError(409, `Server canonical metricWorkerVersion is ${DEFAULT_ANALYZER_VERSION}; client declared ${input.metricWorkerVersion}`);
  }
  if (input.minimumClientVersion !== SERVER_CANONICAL_MINIMUM_CLIENT_VERSION) {
    throw new HttpError(409, `Server canonical minimumClientVersion is ${SERVER_CANONICAL_MINIMUM_CLIENT_VERSION}; client declared ${input.minimumClientVersion}`);
  }

  const recipeRules = asJsonObject(input.canonicalRecipeRules);
  const outputRules = asJsonObject(input.canonicalOutputRules);
  for (const [key, expected] of Object.entries(SERVER_CANONICAL_RECIPE_RULES)) {
    if (recipeRules?.[key] !== expected) {
      throw new HttpError(409, `Server canonical recipe rule ${key}=${expected} but client declared ${String(recipeRules?.[key])}`);
    }
  }
  for (const [key, expected] of Object.entries(SERVER_CANONICAL_OUTPUT_RULES)) {
    if (outputRules?.[key] !== expected) {
      throw new HttpError(409, `Server canonical output rule ${key}=${expected} but client declared ${String(outputRules?.[key])}`);
    }
  }

  return {
    protocolVersion: SERVER_CANONICAL_PROTOCOL_VERSION,
    sourceSuiteVersion: suiteVersion,
    minimumClientVersion: SERVER_CANONICAL_MINIMUM_CLIENT_VERSION,
    canonicalRecipeRules: SERVER_CANONICAL_RECIPE_RULES,
    canonicalOutputRules: SERVER_CANONICAL_OUTPUT_RULES,
    metricWorkerVersion: DEFAULT_ANALYZER_VERSION,
  };
}

function sha256Hex(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function toBase64Url(buffer: Buffer): string {
  return buffer.toString('base64url');
}

function fromBase64Url(value: string): Buffer {
  return Buffer.from(value, 'base64url');
}

function compareBytes(left: Buffer, right: Buffer): boolean {
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function signUploadToken(payload: JsonObject, secret: string): string {
  const body = toBase64Url(Buffer.from(JSON.stringify(payload), 'utf8'));
  const signature = crypto.createHmac('sha256', secret).update(body).digest();
  return `${body}.${toBase64Url(signature)}`;
}

function verifyUploadToken(token: string, secret: string): JsonObject {
  const parts = token.split('.');
  const [body, sig] = parts;
  if (parts.length !== 2 || !body || !sig || !/^[A-Za-z0-9_-]+$/.test(body) || !/^[A-Za-z0-9_-]+$/.test(sig)) throw new HttpError(401, 'Malformed upload token');
  const expected = crypto.createHmac('sha256', secret).update(body).digest();
  const provided = fromBase64Url(sig);
  if (!compareBytes(expected, provided)) throw new HttpError(401, 'Invalid upload token signature');
  try {
    const parsed = asJsonObject(JSON.parse(fromBase64Url(body).toString('utf8')));
    if (parsed) return parsed;
  } catch { /* Invalid signed payloads are still invalid capabilities. */ }
  throw new HttpError(401, 'Malformed upload token payload');
}

function buildObjectKey(sha256: string): string {
  return path.join('objects', sha256.slice(0, 2), sha256);
}

async function hashFile(filePath: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

async function ensureParentDir(filePath: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

type StoredObjectReference = {
  key: string;
  absolutePath: string;
  observedBytes: number;
  deduplicated: boolean;
};

type StorageCapacitySnapshot = {
  availableBytes: number | null;
  freeBytes: number | null;
};

class LocalArtifactStorage {
  constructor(private readonly config: ArtifactStorageConfig) {}

  resolveAbsolutePath(key: string): string {
    return path.join(this.config.rootDir, key);
  }

  async hasObject(key: string, expectedSize: number): Promise<boolean> {
    const absolutePath = this.resolveAbsolutePath(key);
    try {
      const stats = await stat(absolutePath);
      return stats.isFile() && stats.size === expectedSize;
    } catch {
      return false;
    }
  }

  async publishObjectStream(input: {
    expectedSha256: string;
    expectedSize: number;
    maxBytes: number;
    source: NodeJS.ReadableStream;
    signal?: AbortSignal;
    validateStagedObject?: (filePath: string) => Promise<void>;
  }): Promise<StoredObjectReference> {
    const key = buildObjectKey(input.expectedSha256);
    const absolutePath = this.resolveAbsolutePath(key);
    await ensureParentDir(absolutePath);
    const stagingRoot = path.join(this.config.rootDir, '.staging');
    await mkdir(stagingRoot, { recursive: true });
    const tempDir = await mkdtemp(path.join(stagingRoot, 'encodingdb-artifact-'));
    const tempFile = path.join(tempDir, input.expectedSha256);
    const hash = crypto.createHash('sha256');
    let observedBytes = 0;
    let published = false;
    const output = createWriteStream(tempFile, { flags: 'wx' });
    const validator = new Transform({
      transform(chunk, _encoding, callback) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        observedBytes += buffer.byteLength;
        if (observedBytes > input.maxBytes) {
          callback(new HttpError(413, 'Artifact exceeds maximum allowed size'));
          return;
        }
        if (observedBytes > input.expectedSize) {
          callback(new HttpError(400, 'Artifact byte size exceeds authorization'));
          return;
        }
        hash.update(buffer);
        callback(null, buffer);
      },
    });
    try {
      await pipelineAsync(input.source, validator, output, { signal: input.signal });
      if (observedBytes !== input.expectedSize) {
        throw new HttpError(400, 'Artifact byte size does not match authorization');
      }
      const observedHash = hash.digest('hex');
      if (observedHash !== input.expectedSha256) {
        throw new HttpError(400, 'Artifact sha256 does not match authorization');
      }
      if (input.validateStagedObject) {
        await input.validateStagedObject(tempFile);
      }
      if (await this.hasObject(key, input.expectedSize)) {
        return {
          key,
          absolutePath,
          observedBytes,
          deduplicated: true,
        };
      }
      try {
        await rename(tempFile, absolutePath);
        published = true;
      } catch {
        if (!(await this.hasObject(key, input.expectedSize))) {
          throw new Error(`Failed to persist artifact object ${input.expectedSha256}`);
        }
      }
      return {
        key,
        absolutePath,
        observedBytes,
        deduplicated: !published,
      };
    } catch (error) {
      output.destroy();
      // Keep hash-verified invalid media as evidence; incomplete transport staging is disposable.
      if (observedBytes === input.expectedSize && error instanceof HttpError && error.message.includes('media contract')) {
        const quarantine = path.join(this.config.rootDir, '.quarantine', input.expectedSha256);
        await ensureParentDir(quarantine);
        await rename(tempFile, quarantine);
      }
      throw error;
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }

  async linkExistingObject(sha256: string, expectedSize: number): Promise<{ key: string; absolutePath: string } | null> {
    const key = buildObjectKey(sha256);
    const absolutePath = this.resolveAbsolutePath(key);
    if (!(await this.hasObject(key, expectedSize))) return null;
    return { key, absolutePath };
  }

  async cleanupAbandonedStaging(): Promise<void> {
    const stagingRoot = path.join(this.config.rootDir, '.staging');
    await mkdir(stagingRoot, { recursive: true });
    const deadlineMs = Number(process.env.ARTIFACT_UPLOAD_DEADLINE_MS || 300_000) + Number(process.env.ARTIFACT_NATIVE_TIMEOUT_MS || 300_000);
    const cutoff = Date.now() - Math.max(86_400_000, deadlineMs * 2);
    let inspected = 0;
    for await (const entry of await opendir(stagingRoot)) {
      if (++inspected > 1000) break;
      if (!entry.isDirectory() || !entry.name.startsWith('encodingdb-artifact-')) continue;
      const directory = path.join(stagingRoot, entry.name);
      try { if ((await stat(directory)).mtimeMs < cutoff) await rm(directory, { recursive: true, force: true }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
  }

  async inspectCapacity(): Promise<StorageCapacitySnapshot> {
    await mkdir(this.config.rootDir, { recursive: true });
    try {
      const value = await statfs(this.config.rootDir);
      const blockSize = Number(value.bsize || 0);
      const availableBlocks = Number((value as { bavail?: number | bigint }).bavail ?? 0);
      const freeBlocks = Number((value as { bfree?: number | bigint }).bfree ?? 0);
      if (!Number.isFinite(blockSize) || blockSize <= 0) {
        return { availableBytes: null, freeBytes: null };
      }
      return {
        availableBytes: availableBlocks >= 0 ? Math.trunc(availableBlocks * blockSize) : null,
        freeBytes: freeBlocks >= 0 ? Math.trunc(freeBlocks * blockSize) : null,
      };
    } catch {
      return { availableBytes: null, freeBytes: null };
    }
  }
}

function asJsonObject(value: unknown): JsonObject | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : null;
}

function requestedGopFramesFrom(raw: unknown): number | null {
  const settings = asJsonObject(raw);
  const value = Number(settings?.gopFrames);
  return Number.isInteger(value) && value > 0 ? value : null;
}

function nowIso(): string {
  return new Date().toISOString();
}

function normalizeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function inferMediaContainerFromFormatName(formatName: string | null | undefined): string | null {
  if (!formatName) return null;
  const formats = formatName.split(',').map((value) => value.trim().toLowerCase()).filter(Boolean);
  if (formats.some((value) => ['mp4', 'mov', 'm4v', '3gp', '3g2', 'mj2'].includes(value))) return 'mp4';
  if (formats.some((value) => ['matroska', 'mkv'].includes(value))) return 'mkv';
  if (formats.includes('webm')) return 'webm';
  return formats[0] ?? null;
}

export function inferBitDepth(pixelFormat: string | null | undefined, rawBits: number | null): number | null {
  if (rawBits != null && Number.isFinite(rawBits) && rawBits > 0) {
    return Math.trunc(rawBits);
  }
  const text = String(pixelFormat || '').toLowerCase();
  if (text.includes('p010') || text.includes('10le')) return 10;
  const packedDepth = text.match(/(?:p|gray)(9|10|12|14|16)(?:le|be)?(?:$|[^0-9])/);
  if (packedDepth?.[1]) return Number(packedDepth[1]);
  if (text.includes('12le')) return 12;
  if (text.includes('14le')) return 14;
  if (text.includes('16le')) return 16;
  if (text) return 8;
  return null;
}

function inferChromaSubsampling(pixelFormat: string | null | undefined): string | null {
  const text = String(pixelFormat || '').toLowerCase();
  if (!text) return null;
  if (text.includes('444')) return '4:4:4';
  if (text.includes('422')) return '4:2:2';
  if (text.includes('420') || text.includes('nv12') || text.includes('p010')) return '4:2:0';
  if (text.includes('411')) return '4:1:1';
  return null;
}

function parseRatio(value: string | null | undefined): number | null {
  if (!value) return null;
  const [rawLeft, rawRight] = value.split('/');
  if (!rawLeft || !rawRight) return null;
  const left = Number(rawLeft);
  const right = Number(rawRight);
  if (!Number.isFinite(left) || !Number.isFinite(right) || right === 0) return null;
  return left / right;
}

function approxEqual(left: number, right: number, tolerance: number): boolean {
  return Math.abs(left - right) <= tolerance;
}

function assertArtifactRole(input: string): asserts input is ArtifactRoleValue {
  if (!VALID_ARTIFACT_ROLE_VALUES.includes(input as ArtifactRoleValue)) {
    throw new Error(`Unsupported artifact role ${input}`);
  }
}

export function validateProbeAgainstRun(bundle: RunArtifactBundle, probePayload: JsonObject): {
  mediaContainer: string | null;
  durationSeconds: number;
  videoPacketBytesExpectedDurationSeconds: number;
  stateDetails: JsonObject;
} {
  const streams = Array.isArray(probePayload.streams) ? probePayload.streams : [];
  const format = asJsonObject(probePayload.format);
  const videoStreams = streams
    .map((stream) => asJsonObject(stream))
    .filter((stream): stream is JsonObject => stream != null && stream.codec_type === 'video');
  const nonVideoStreams = streams
    .map((stream) => asJsonObject(stream))
    .filter((stream): stream is JsonObject => stream != null && stream.codec_type !== 'video');
  if (videoStreams.length !== 1) {
    throw new Error(`Expected exactly one video stream, found ${videoStreams.length}`);
  }
  if (nonVideoStreams.length > 0) {
    throw new Error('Canonical encoded artifacts must not contain auxiliary audio/subtitle/data streams');
  }

  const video = videoStreams[0]!;
  const frames = (Array.isArray(probePayload.frames) ? probePayload.frames : [])
    .map((frame) => asJsonObject(frame))
    .filter((frame): frame is JsonObject => frame != null && frame.media_type === 'video');
  const width = Number(video.width ?? 0);
  const height = Number(video.height ?? 0);
  if (width !== bundle.run.testClip.width || height !== bundle.run.testClip.height) {
    throw new Error(`Encoded dimensions ${width}x${height} do not match canonical clip ${bundle.run.testClip.width}x${bundle.run.testClip.height}`);
  }

  const cadenceParts = /^(\d+)\/(\d+)$/.exec(String(video.avg_frame_rate ?? ''));
  if (!cadenceParts || BigInt(cadenceParts[2]!) === 0n || BigInt(cadenceParts[1]!) * BigInt(bundle.run.testClip.frameRateDenominator) !== BigInt(cadenceParts[2]!) * BigInt(bundle.run.testClip.frameRateNumerator)) throw new Error('Encoded frame rate rational does not match canonical cadence');
  const frameRate = parseRatio(String(video.avg_frame_rate));
  const expectedFrameRate = bundle.run.testClip.frameRateNumerator / bundle.run.testClip.frameRateDenominator;
  if (frameRate == null || !approxEqual(frameRate, expectedFrameRate, 1e-7)) {
    throw new Error(`Encoded frame rate ${frameRate ?? 'unknown'} does not match canonical clip ${expectedFrameRate}`);
  }

  const expectedCount = bundle.run.testClip.exactFrameCount;
  if (frames.length !== expectedCount) throw new Error(`Decoded frame count ${frames.length} does not match canonical ${expectedCount}`);
  const frameInterval = 1 / expectedFrameRate;
  for (const [index, frame] of frames.entries()) {
    const timestamp = Number(frame.best_effort_timestamp_time ?? frame.pts_time);
    if (!Number.isFinite(timestamp) || Math.abs(timestamp - index * frameInterval) > 0.0011) {
      throw new Error(`Decoded frame ${index} timestamp ${timestamp} violates zero-origin constant cadence contract`);
    }
    if (Number(frame.interlaced_frame ?? 0) !== 0) throw new Error(`Decoded frame ${index} is interlaced`);
    if (Number(frame.decode_error_flags ?? 0) !== 0) throw new Error(`Decoded frame ${index} reports errors`);
  }
  const pixelFormat = String(video.pix_fmt ?? '');
  if (pixelFormat && pixelFormat.toLowerCase() !== bundle.run.recipe.pixelFormat.toLowerCase()) {
    throw new Error(`Encoded pixel format ${pixelFormat} does not match recipe ${bundle.run.recipe.pixelFormat}`);
  }

  const bitDepth = inferBitDepth(pixelFormat, video.bits_per_raw_sample != null ? Number(video.bits_per_raw_sample) : null);
  if (bitDepth != null && bitDepth !== bundle.run.recipe.bitDepth) {
    throw new Error(`Encoded bit depth ${bitDepth} does not match recipe ${bundle.run.recipe.bitDepth}`);
  }

  const chroma = inferChromaSubsampling(pixelFormat);
  if (chroma && chroma !== bundle.run.recipe.chromaSubsampling) {
    throw new Error(`Encoded chroma subsampling ${chroma} does not match recipe ${bundle.run.recipe.chromaSubsampling}`);
  }

  const mediaContainer = inferMediaContainerFromFormatName(String(format?.format_name ?? ''));
  const expectedContainer = bundle.run.recipe.containerFormat?.toLowerCase() ?? null;
  if (expectedContainer && mediaContainer && !mediaContainer.includes(expectedContainer)) {
    throw new Error(`Encoded container ${mediaContainer} does not match recipe ${expectedContainer}`);
  }

  const codecName = String(video.codec_name ?? '').toLowerCase();
  const codecFamily = bundle.run.recipe.codecFamily.toLowerCase();
  if (codecName && !codecName.includes(codecFamily.replace('h265', 'hevc'))) {
    if (!(codecFamily === 'h264' && codecName.includes('avc')) && !(codecFamily === 'hevc' && codecName.includes('h265'))) {
      throw new Error(`Encoded codec ${codecName} does not match recipe family ${codecFamily}`);
    }
  }

  const observedCodecTag = String(video.codec_tag_string ?? '').toLowerCase() || null;
  if (bundle.run.recipe.videoCodecTag && observedCodecTag !== bundle.run.recipe.videoCodecTag.toLowerCase()) {
    throw new Error(`Encoded codec tag ${observedCodecTag ?? 'unknown'} does not match recipe ${bundle.run.recipe.videoCodecTag}`);
  }
  const observedProfile = String(video.profile ?? '').toLowerCase() || null;
  if (bundle.run.recipe.profile && observedProfile !== bundle.run.recipe.profile.toLowerCase()) {
    throw new Error(`Encoded profile ${observedProfile ?? 'unknown'} does not match recipe ${bundle.run.recipe.profile}`);
  }
  const observedLevel = video.level == null ? null : String(video.level).toLowerCase();
  if (bundle.run.recipe.level && observedLevel !== bundle.run.recipe.level.toLowerCase()) {
    throw new Error(`Encoded level ${observedLevel ?? 'unknown'} does not match recipe ${bundle.run.recipe.level}`);
  }
  const colorExpectations: ReadonlyArray<[string, unknown, string | null | undefined]> = [
    ['color primaries', video.color_primaries, bundle.run.testClip.colorPrimaries],
    ['transfer characteristics', video.color_transfer, bundle.run.testClip.transferCharacteristics],
    ['matrix coefficients', video.color_space, bundle.run.testClip.matrixCoefficients],
    ['color range', video.color_range, bundle.run.testClip.colorRange],
  ];
  for (const [label, observedRaw, expectedRaw] of colorExpectations) {
    if (expectedRaw && String(observedRaw ?? '').toLowerCase() !== expectedRaw.toLowerCase()) {
      throw new Error(`Encoded ${label} ${String(observedRaw ?? 'unknown')} does not match source ${expectedRaw}`);
    }
  }
  const observedBFrames = Number(video.has_b_frames ?? 0);
  if (bundle.run.recipe.bFrames === 0 && observedBFrames !== 0) {
    throw new Error(`Encoded stream contains B-frame reordering but recipe requires none`);
  }
  if (bundle.run.recipe.frameReordering === false && observedBFrames !== 0) {
    throw new Error(`Encoded stream reorders frames but recipe disables frame reordering`);
  }
  const keyframeIndexes = frames
    .map((frame, index) => Number(frame.key_frame ?? 0) === 1 ? index : null)
    .filter((index): index is number => index != null);
  // The suite-specified GOP (requested recipe) is the only max-interval bound.
  // gopSize/keyframeInterval columns carry OBSERVED effective keyframe
  // intervals (max/min scene-cut gaps); keyframeInterval is a minimum and must
  // never cap intervals — that rejected valid scene-cut software output.
  const expectedKeyframeInterval = bundle.run.recipe.requestedGopFrames ?? null;
  if (expectedKeyframeInterval != null && keyframeIndexes.length > 1) {
    const intervals = keyframeIndexes.slice(1).map((index, offset) => index - keyframeIndexes[offset]!);
    if (intervals.some((interval) => interval > expectedKeyframeInterval)) {
      throw new Error(`Encoded keyframe interval exceeds recipe GOP ${expectedKeyframeInterval}`);
    }
  }

  const durationSeconds = Number(video.duration ?? format?.duration);
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error('Unable to determine encoded artifact duration');
  }
  if (Math.abs(durationSeconds - bundle.run.testClip.exactDurationSeconds) > 0.002) {
    throw new Error(`Encoded duration ${durationSeconds} does not match canonical ${bundle.run.testClip.exactDurationSeconds}`);
  }

  return {
    mediaContainer,
    durationSeconds,
    videoPacketBytesExpectedDurationSeconds: durationSeconds,
    stateDetails: {
      validatedAt: nowIso(),
      probe: probePayload,
      expected: {
        width: bundle.run.testClip.width,
        height: bundle.run.testClip.height,
        frameRate: expectedFrameRate,
        pixelFormat: bundle.run.recipe.pixelFormat,
        bitDepth: bundle.run.recipe.bitDepth,
        chromaSubsampling: bundle.run.recipe.chromaSubsampling,
      },
      observed: {
        codecName,
        codecTag: observedCodecTag,
        profile: observedProfile,
        level: observedLevel,
        hasBFrames: observedBFrames,
        keyframeIndexes,
        width,
        height,
        frameRate,
        pixelFormat,
        bitDepth,
        chromaSubsampling: chroma,
        mediaContainer,
      },
    },
  };
}

export async function streamPacketEvidence(filePath: string): Promise<{ bytes: number; packetCount: number }> {
  const { stdout } = await runNativeProcess('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=size', '-of', 'csv=p=0', filePath], { timeoutMs: Number(process.env.ARTIFACT_PROBE_TIMEOUT_MS || 60_000) });
  const sizes = stdout.trim().split(/\r?\n/).filter(Boolean).map(Number);
  if (!sizes.length || sizes.some(size => !Number.isSafeInteger(size) || size <= 0)) throw new Error('Invalid video packet evidence');
  return { bytes: sizes.reduce((a, b) => a + b, 0), packetCount: sizes.length };
}

export async function probeMedia(filePath: string): Promise<JsonObject> {
  const { stdout, stderr } = await execFileAsync('ffprobe', [
    '-v', 'error',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    '-show_frames',
    '-show_entries', 'format:stream:frame=media_type,best_effort_timestamp_time,pts_time,key_frame,decode_error_flags,interlaced_frame',
    filePath,
  ], { maxBuffer: 10 * 1024 * 1024, timeoutMs: Number(process.env.ARTIFACT_PROBE_TIMEOUT_MS || 60_000) });
  if (stderr.trim()) throw new Error(`Decoded media reported errors: ${stderr.slice(-4096)}`);
  return JSON.parse(stdout) as JsonObject;
}

async function readFfmpegVersion(): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('ffmpeg', ['-version'], { maxBuffer: 1024 * 1024 });
    return stdout.split('\n')[0]?.trim() || null;
  } catch {
    return null;
  }
}

function flattenCliTokens(values: ReadonlyArray<string>): string[] {
  return values.flatMap((value) => value.split(' ').map((part) => part.trim()).filter(Boolean));
}

async function ensureCanonicalReferencePath(testClip: StoredTestClip): Promise<string> {
  const provenance = asJsonObject(testClip.sourceProvenance);
  const packagedFileName = typeof provenance?.fileName === 'string'
    ? provenance.fileName
    : `${testClip.workloadId}.mkv`;
  const packagedPath = fileURLToPath(new URL(`canonical/${packagedFileName}`, SUITE_V1_MANIFEST_PATH));
  if (await fileExists(packagedPath)) {
    if ((await stat(packagedPath)).size !== testClip.byteSize || await hashFile(packagedPath) !== testClip.sha256) {
      throw new Error(`Packaged canonical reference ${path.basename(packagedPath)} failed manifest verification`);
    }
    return packagedPath;
  }

  const candidates = provenance ? [
    provenance.referencePath,
    provenance.localPath,
    provenance.canonicalPath,
    provenance.path,
  ] : [];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    if (await fileExists(candidate)) {
      if ((await stat(candidate)).size === testClip.byteSize && await hashFile(candidate) === testClip.sha256) {
        return candidate;
      }
    }
  }

  const acquisition = asJsonObject(provenance?.acquisition);
  const fileName = typeof provenance?.fileName === 'string' ? provenance.fileName : `${testClip.workloadId}.mkv`;
  if (!acquisition || acquisition.kind !== 'generated' || typeof acquisition.ffmpegLavfi !== 'string') {
    throw new Error('Canonical source provenance does not provide a resolvable local path or deterministic generation recipe');
  }

  const deterministicFlags = Array.isArray(acquisition.deterministicFlags)
    ? acquisition.deterministicFlags.filter((value): value is string => typeof value === 'string')
    : [];
  const outputDir = path.join(os.tmpdir(), 'encodingdb-canonical-references');
  await mkdir(outputDir, { recursive: true });
  const absolutePath = path.join(outputDir, `${testClip.sha256}-${fileName}`);
  if (await fileExists(absolutePath)) {
    if ((await stat(absolutePath)).size === testClip.byteSize && await hashFile(absolutePath) === testClip.sha256) {
      return absolutePath;
    }
  }

  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'encodingdb-reference-build-'));
  const tempPath = path.join(tempDir, fileName);
  try {
    const ffmpegArgs = [
      '-hide_banner',
      '-loglevel', 'error',
      '-f', 'lavfi',
      '-i', acquisition.ffmpegLavfi,
      '-frames:v', String(testClip.exactFrameCount),
      '-an',
      '-sn',
      '-dn',
      ...flattenCliTokens(deterministicFlags),
      '-vf', 'setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709:field_mode=prog',
      '-pix_fmt', testClip.pixelFormat,
      ...(testClip.colorPrimaries ? ['-color_primaries', testClip.colorPrimaries] : []),
      ...(testClip.transferCharacteristics ? ['-color_trc', testClip.transferCharacteristics] : []),
      ...(testClip.matrixCoefficients ? ['-colorspace', testClip.matrixCoefficients] : []),
      ...(testClip.colorRange ? ['-color_range', testClip.colorRange] : []),
      '-c:v', String(acquisition.videoCodec || 'ffv1'),
      '-level', '3',
      '-coder', '1',
      '-context', '1',
      '-g', '1',
      '-slices', '16',
      '-slicecrc', '1',
      tempPath,
    ];
    await execFileAsync('ffmpeg', ffmpegArgs, { maxBuffer: 10 * 1024 * 1024 });
    const builtHash = await hashFile(tempPath);
    if (builtHash !== testClip.sha256) {
      throw new Error(`Generated canonical reference hash ${builtHash} did not match manifest ${testClip.sha256}`);
    }
    const builtSize = (await stat(tempPath)).size;
    if (builtSize !== testClip.byteSize) {
      throw new Error(`Generated canonical reference size ${builtSize} did not match manifest ${testClip.byteSize}`);
    }
    const probe = await probeMedia(tempPath);
    const stream = Array.isArray(probe.streams) ? probe.streams.find((entry) => asJsonObject(entry)?.codec_type === 'video') : null;
    const video = asJsonObject(stream);
    if (!video || Number(video.width) !== testClip.width || Number(video.height) !== testClip.height) {
      throw new Error('Generated canonical reference did not match expected clip dimensions');
    }
    await ensureParentDir(absolutePath);
    await copyFile(tempPath, absolutePath);
    return absolutePath;
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function runFfmpegQualityFilter(args: string[]): Promise<string> {
  const { stderr } = await execFileAsync('ffmpeg', args, {
    maxBuffer: 10 * 1024 * 1024,
  });
  return stderr;
}

export function buildDiagnosticFilterInputs(frameRate: number): string {
  if (!Number.isFinite(frameRate) || frameRate <= 0) {
    throw new Error('Diagnostic frame rate must be a finite positive number');
  }
  // FFmpeg 7.1 setpts clears frame-rate metadata to 1/0; XPSNR divides by that
  // denominator. Restore the source cadence after normalizing timestamps.
  const normalization = `fps=${frameRate},settb=AVTB,setpts=N/(${frameRate}*TB),fps=${frameRate}`;
  return `[0:v]${normalization}[distorted];[1:v]${normalization}[reference]`;
}

export function applyReportedMeasurementValidity(result: AuthoritativeAnalysisResult, reported: unknown): AuthoritativeAnalysisResult {
  const check = asJsonObject(reported);
  const states = Object.fromEntries(['overallValidity', 'environmentValidity', 'structuralValidity'].map(key => {
    const value = asJsonObject(check?.[key]);
    const state = typeof value?.state === 'string' ? value.state.toLowerCase() : 'unknown';
    const reasons = Array.isArray(value?.reasons) ? value.reasons.map(reason => String(asJsonObject(reason)?.severity ?? '').toLowerCase()) : [];
    return [key, state === 'invalid' || reasons.includes('invalid') ? 'invalid' : state === 'suspect' || reasons.includes('suspect') ? 'suspect' : state === 'valid' ? 'valid' : 'unknown'];
  }));
  const invalid = Object.values(states).includes('invalid');
  const suspect = Object.values(states).some(state => state !== 'valid');
  const reason = invalid ? 'Client reported invalid measurement or environment evidence' : suspect ? 'Client measurement/environment validity is suspect, missing or unknown' : null;
  const runStatus = ['INVALID', 'REJECTED'].includes(result.runStatus) ? result.runStatus : invalid ? 'INVALID' : suspect ? 'SUSPECT' : result.runStatus;
  return { ...result, runStatus,
    runStatusReason: reason && !result.runStatusReason?.includes(reason) ? [result.runStatusReason, reason].filter(Boolean).join('; ') : result.runStatusReason,
    artifactState: runStatus !== 'ACCEPTED' && result.artifactState === 'RETAINED' ? 'VERIFIED' : result.artifactState,
    artifactStateReason: reason ?? result.artifactStateReason ?? null,
    analysisProvenance: { ...result.analysisProvenance, reportedMeasurementValidity: { states, reported: reported ?? null, disposition: invalid ? 'INVALID' : suspect ? 'SUSPECT' : 'VALID', trust: 'Client self-report; valid is not remote attestation' } },
  };
}

export class FfmpegArtifactAnalyzer implements ArtifactAnalyzer {
  private readonly vmafModelPath: string;

  constructor(private readonly analyzerVersion: string) {
    this.vmafModelPath = fileURLToPath(new URL(`../../resources/vmaf/${VMAF_MODEL_FILENAME}`, import.meta.url));
  }

  async analyze(input: AnalyzeArtifactInput): Promise<AuthoritativeAnalysisResult> {
    if (input.bundle.artifact?.sha256) {
      if ((await stat(input.artifactPath)).size !== input.bundle.artifact.byteSize) throw new Error('Stored artifact size no longer matches immutable identity');
      if (await hashFile(input.artifactPath) !== input.bundle.artifact.sha256) throw new Error('Stored artifact sha256 no longer matches immutable identity');
    }
    if (sha256Hex(await readFile(this.vmafModelPath)) !== VMAF_MODEL_SHA256) throw new Error('Installed VMAF model hash does not match server identity');
    const installedBuild = await installedWorkerProvenance();
    const probePayload = await probeMedia(input.artifactPath);
    const packetEvidence = await streamPacketEvidence(input.artifactPath);
    const ffmpegVersion = await readFfmpegVersion();
    const validation = validateProbeAgainstRun(input.bundle, probePayload);
    const referencePath = await ensureCanonicalReferencePath(input.bundle.run.testClip);
    validateProbeAgainstRun({ ...input.bundle, run: { ...input.bundle.run, recipe: { ...input.bundle.run.recipe, pixelFormat: input.bundle.run.testClip.pixelFormat, bitDepth: input.bundle.run.testClip.bitDepth, chromaSubsampling: input.bundle.run.testClip.chromaSubsampling, containerFormat: null, codecFamily: 'ffv1', profile: null, level: null, videoCodecTag: null, bFrames: null, frameReordering: null, keyframeInterval: null, gopSize: null, requestedGopFrames: null } } }, await probeMedia(referencePath));
    const referenceStats = await stat(referencePath);
    if (!referenceStats.isFile()) {
      throw new Error(`Canonical reference path ${referencePath} is not a file`);
    }

    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'encodingdb-quality-'));
    try {
      const vmafLogPath = path.join(tempDir, 'vmaf.json');
      const source = {
        width: input.bundle.run.testClip.width,
        height: input.bundle.run.testClip.height,
        frameRate: input.bundle.run.testClip.frameRateNumerator / input.bundle.run.testClip.frameRateDenominator,
        dynamicRange: 'sdr' as const,
        expectedFrameCount: input.bundle.run.testClip.exactFrameCount,
      };
      const plan = resolveQualityAnalysisExecutionPlan(source, this.vmafModelPath, vmafLogPath);
      const diagnosticInputs = buildDiagnosticFilterInputs(source.frameRate);
      await execFileAsync('ffmpeg', [
        '-hide_banner',
        '-loglevel', 'error',
        '-i', input.artifactPath,
        '-i', referencePath,
        '-lavfi', plan.filterGraph,
        '-an',
        '-f', 'null',
        '-',
      ], { maxBuffer: 10 * 1024 * 1024 });
      if ((await stat(vmafLogPath)).size > 10 * 1024 * 1024) throw new Error('VMAF report exceeds output budget');
      const vmafReport = await readFile(vmafLogPath, 'utf8');
      const xpsnrReport = await runFfmpegQualityFilter([
        '-hide_banner',
        '-i', input.artifactPath,
        '-i', referencePath,
        '-lavfi', `${diagnosticInputs};[distorted][reference]xpsnr=stats_file=${path.join(tempDir, 'xpsnr.log')}:shortest=1:repeatlast=0`,
        '-an',
        '-f', 'null',
        '-',
      ]);
      const ssimReport = await runFfmpegQualityFilter([
        '-hide_banner',
        '-i', input.artifactPath,
        '-i', referencePath,
        '-lavfi', `${diagnosticInputs};[distorted][reference]ssim=stats_file=${path.join(tempDir, 'ssim.log')}:shortest=1:repeatlast=0`,
        '-an',
        '-f', 'null',
        '-',
      ]);
      const psnrReport = await runFfmpegQualityFilter([
        '-hide_banner',
        '-i', input.artifactPath,
        '-i', referencePath,
        '-lavfi', `${diagnosticInputs};[distorted][reference]psnr=stats_file=${path.join(tempDir, 'psnr.log')}:shortest=1:repeatlast=0`,
        '-an',
        '-f', 'null',
        '-',
      ]);

      for (const metric of ['xpsnr', 'ssim', 'psnr']) {
        const statsPath = path.join(tempDir, `${metric}.log`);
        if ((await stat(statsPath)).size > 10 * 1024 * 1024) throw new Error(`${metric} frame report exceeds output budget`);
        const frames = (await readFile(statsPath, 'utf8')).split(/\r?\n/).filter(line => /^n:\s*\d+/.test(line));
        if (frames.length !== source.expectedFrameCount || frames.some((line, index) => Number(/^n:\s*(\d+)/.exec(line)?.[1]) !== index + 1)) throw new Error(`${metric} did not cover the complete canonical frame sequence`);
      }
      const authoritative = buildAuthoritativeQualityAnalysisRecord({
        source,
        metricModelPath: this.vmafModelPath,
        analysisWorkerVersion: this.analyzerVersion,
        vmafReport,
        xpsnrReport,
        ssimReport,
        psnrReport,
        ffmpegVersion,
      });

      const fileStats = await stat(input.artifactPath);
      const videoBitrateBps = packetEvidence.bytes > 0
        ? Number(((packetEvidence.bytes * 8) / validation.videoPacketBytesExpectedDurationSeconds).toFixed(6))
        : null;
      const containerBitrateBps = fileStats.size > 0
        ? Number(((fileStats.size * 8) / validation.durationSeconds).toFixed(6))
        : null;
      const suspicious = authoritative.metricDisagreement.flagged;
      return applyReportedMeasurementValidity({
        metricModelId: authoritative.metricModelId,
        qualityContextId: authoritative.qualityContextId,
        analysisWorkerVersion: authoritative.analysisWorkerVersion,
        analysisStatus: suspicious ? 'SUSPECT' : 'COMPLETE',
        analysisProvenance: {
          ...authoritative.analysisProvenance,
          ...installedBuild,
          pipelineVersion: ARTIFACT_PIPELINE_VERSION,
          ffprobeValidatedAt: nowIso(),
          referencePath,
          timingTrustBoundary: 'Server verifies decoded pixels and internal consistency; anonymous hardware timing is not remotely attested',
          diagnosticFrameCount: source.expectedFrameCount,
          packetByteMethod: 'ffprobe-video-packet-size-sum',
        },
        vmafMean: authoritative.vmafMean,
        vmafMedian: authoritative.vmafMedian,
        vmafP1: authoritative.vmafP1,
        vmafP5: authoritative.vmafP5,
        vmafMin: authoritative.vmafMin,
        vmafMax: authoritative.vmafMax,
        vmafStdDev: authoritative.vmafStdDev,
        vmafHarmonicMean: authoritative.vmafHarmonicMean,
        worstFrameIndex: authoritative.worstFrameIndex,
        worstFrameTimestampMs: authoritative.worstFrameTimestampMs,
        belowThresholdFractions: authoritative.belowThresholdFractions,
        vmafDistribution: authoritative.vmafDistribution,
        xpsnr: authoritative.xpsnr,
        ssim: authoritative.ssim,
        psnr: authoritative.psnr,
        videoBitrateBps,
        videoPayloadBytes: packetEvidence.bytes,
        videoPacketCount: packetEvidence.packetCount,
        measuredDurationSeconds: validation.videoPacketBytesExpectedDurationSeconds,
        bitrateMethod: 'ffprobe-video-packet-size-sum',
        containerBitrateBps,
        fileSizeBytes: fileStats.size,
        runStatus: suspicious ? 'SUSPECT' : 'ACCEPTED',
        runStatusReason: suspicious ? 'Metric disagreement diagnostics flagged the run for review' : null,
        artifactState: suspicious ? 'VERIFIED' : 'RETAINED',
        artifactStateReason: suspicious ? 'Awaiting manual review after analysis disagreement diagnostic' : null,
        artifactStateDetails: validation.stateDetails,
      }, input.bundle.run.preRunEnvironmentCheck);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }
}

class WindowCounter {
  private readonly windows = new Map<string, { resetAt: number; count: number }>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
  ) {}

  check(key: string): boolean {
    const now = Date.now();
    const current = this.windows.get(key);
    if (!current || current.resetAt <= now) {
      this.windows.set(key, { resetAt: now + this.windowMs, count: 1 });
      return true;
    }
    current.count += 1;
    if (current.count > this.max) return false;
    return true;
  }
}

function requestIp(req: express.Request): string {
  return String(req.ip || req.headers['x-forwarded-for'] || 'unknown');
}

function buildUploadToken(payload: {
  artifactId: string;
  benchmarkRunId: string;
  role: ArtifactRoleValue;
  sha256: string;
  byteSize: number;
  contentType: string | null;
  exp: number;
}): JsonObject {
  return payload;
}

function bundleToResponse(bundle: RunArtifactBundle): JsonObject {
  return {
    benchmarkRun: {
      id: bundle.run.id,
      payloadHash: bundle.run.payloadHash,
      status: bundle.run.status,
      statusReason: bundle.run.statusReason,
      workloadId: bundle.run.workloadId,
      encodeTimerBoundary: bundle.run.encodeTimerBoundary ?? null,
      energyDomains: bundle.run.energyDomains ?? null,
      decodeBenchmark: bundle.run.decodeBenchmark ?? null,
      measurementGroup: bundle.measurementGroup ?? null,
    },
    artifact: {
      id: bundle.artifact.id,
      benchmarkRunId: bundle.artifact.benchmarkRunId,
      role: bundle.artifact.role,
      sha256: bundle.artifact.sha256,
      byteSize: bundle.artifact.byteSize,
      storageState: bundle.artifact.storageState,
      stateReason: bundle.artifact.stateReason,
      mediaContainer: bundle.artifact.mediaContainer,
      uploadedAt: bundle.artifact.uploadedAt?.toISOString() ?? null,
      verifiedAt: bundle.artifact.verifiedAt?.toISOString() ?? null,
      retainedAt: bundle.artifact.retainedAt?.toISOString() ?? null,
      deletedAt: bundle.artifact.deletedAt?.toISOString() ?? null,
    },
    analyses: bundle.qualityAnalyses
      .slice()
      .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime())
      .map((analysis) => ({
        id: analysis.id,
        benchmarkRunId: analysis.benchmarkRunId,
        artifactId: analysis.artifactId,
        status: analysis.status,
        metricModelId: analysis.metricModelId,
        qualityContextId: analysis.qualityContextId,
        analysisWorkerVersion: analysis.analysisWorkerVersion,
        vmafMean: analysis.vmafMean,
        vmafMedian: analysis.vmafMedian,
        vmafP1: analysis.vmafP1,
        vmafP5: analysis.vmafP5,
        vmafMin: analysis.vmafMin,
        vmafMax: analysis.vmafMax,
        vmafStdDev: analysis.vmafStdDev,
        vmafHarmonicMean: analysis.vmafHarmonicMean,
        worstFrameIndex: analysis.worstFrameIndex,
        worstFrameTimestampMs: analysis.worstFrameTimestampMs,
        belowThresholdFractions: analysis.belowThresholdFractions,
        vmafDistribution: analysis.vmafDistribution,
        analysisProvenance: analysis.analysisProvenance,
        xpsnr: analysis.xpsnr,
        ssim: analysis.ssim,
        psnr: analysis.psnr,
        videoBitrateBps: analysis.videoBitrateBps,
        videoPayloadBytes: analysis.videoPayloadBytes,
        videoPacketCount: analysis.videoPacketCount,
        measuredDurationSeconds: analysis.measuredDurationSeconds,
        bitrateMethod: analysis.bitrateMethod,
        containerBitrateBps: analysis.containerBitrateBps,
        fileSizeBytes: analysis.fileSizeBytes,
        attemptCount: analysis.attemptCount,
        maxAttempts: analysis.maxAttempts,
        nextRetryAt: analysis.nextRetryAt?.toISOString() ?? null,
        leaseExpiresAt: analysis.leaseExpiresAt?.toISOString() ?? null,
        startedAt: analysis.startedAt?.toISOString() ?? null,
        completedAt: analysis.completedAt?.toISOString() ?? null,
        lastErrorAt: analysis.lastErrorAt?.toISOString() ?? null,
        createdAt: analysis.createdAt.toISOString(),
        updatedAt: analysis.updatedAt.toISOString(),
      })),
  };
}

class AuthoritativeAnalysisCoordinator {
  private active = 0;
  private reserved = 0;
  private started = false;
  private draining = false;
  private stopped = false;
  private readonly claimControllers = new Set<AbortController>();
  private readonly claimTasks = new Set<Promise<void>>();
  private drainTask: Promise<void> | null = null;
  private drainRequested = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly persistence: ArtifactPipelinePersistence,
    private readonly service: ArtifactPipelineService,
    private readonly config: ArtifactPipelineConfig,
  ) {}

  stop(): Promise<void> {
    this.stopped = true;
    this.drainRequested = false;
    if (this.timer) clearInterval(this.timer);
    for (const controller of this.claimControllers) controller.abort();
    return this.waitForStop();
  }

  private async waitForStop(): Promise<void> {
    // A pending claim may still need to release its newly acquired lease.
    if (this.drainTask) await Promise.allSettled([this.drainTask]);
    await Promise.allSettled([...this.claimTasks]);
  }

  start(): void {
    if (this.stopped || this.started) return;
    this.started = true;
    this.timer = setInterval(() => {
      this.requestDrain();
    }, this.config.analysisPollIntervalMs);
    this.timer.unref();
    this.requestDrain();
  }

  kick(): void {
    this.start();
    this.requestDrain();
  }

  private requestDrain(): void {
    if (this.stopped) return;
    this.drainRequested = true;
    if (this.draining) return;
    this.draining = true;
    this.drainTask = this.runDrainLoop();
  }

  private async runDrainLoop(): Promise<void> {
    try {
      while (this.drainRequested && !this.stopped) {
        this.drainRequested = false;
        await this.drainOnce();
      }
    } catch (error) {
      console.error('Artifact queue drain failed:', normalizeError(error));
    } finally {
      this.draining = false;
      if (this.drainRequested && !this.stopped) this.requestDrain();
    }
  }

  private async drainOnce(): Promise<void> {
    await this.service.retryDerivedRecomputes();
    while (!this.stopped && this.active + this.reserved < this.config.analysisMaxConcurrent) {
      this.reserved += 1;
      const leaseToken = crypto.randomUUID();
      const now = new Date();
      const claim = await this.persistence.claimNextQueuedQualityAnalysis({
        leaseToken,
        leaseExpiresAt: new Date(now.getTime() + this.config.analysisLeaseMs),
        now,
      }).finally(() => {
        this.reserved = Math.max(0, this.reserved - 1);
      });
      if (!claim) break;
      if (this.stopped) {
        await this.persistence.markQualityAnalysisRetry({ analysisId: claim.analysis.id, leaseToken: claim.analysis.leaseToken,
          artifactId: claim.bundle.artifact.id, benchmarkRunId: claim.bundle.run.id, nextRetryAt: new Date(), errorMessage: 'Worker stopped before analysis launch' });
        break;
      }
      this.active += 1;
      const task = this.processClaim(claim).finally(() => {
        this.active = Math.max(0, this.active - 1);
        this.claimTasks.delete(task);
        this.requestDrain();
      });
      this.claimTasks.add(task);
    }
  }

  private async processClaim(claim: { bundle: RunArtifactBundle; analysis: StoredQualityAnalysis }): Promise<void> {
    const abort = new AbortController();
    this.claimControllers.add(abort);
    if (this.stopped) abort.abort();
    let renewing = false;
    let renewal: Promise<void> | null = null;
    const renew = setInterval(() => {
      if (renewing || !this.persistence.renewAnalysisLease || !claim.analysis.leaseToken) return;
      renewing = true;
      renewal = this.persistence.renewAnalysisLease(claim.analysis.id, claim.analysis.leaseToken, new Date(Date.now() + this.config.analysisLeaseMs))
        .then(owned => { if (!owned) abort.abort(); }).catch(() => abort.abort()).finally(() => { renewing = false; });
    }, Math.max(10, Math.floor(this.config.analysisLeaseMs / 3)));
    renew.unref();
    try {
      await nativeProcessSignal.run(abort.signal, () => {
        if (abort.signal.aborted) throw new Error('Analysis cancelled on worker shutdown');
        return this.service.processQueuedAnalysis(claim.bundle, claim.analysis);
      });
    } catch (error) {
      const failure = { analysisId: claim.analysis.id, leaseToken: claim.analysis.leaseToken,
        artifactId: claim.bundle.artifact.id, benchmarkRunId: claim.bundle.run.id, errorMessage: normalizeError(error) };
      try {
        if (claim.analysis.attemptCount >= claim.analysis.maxAttempts) await this.persistence.markQualityAnalysisFailed(failure);
        else await this.persistence.markQualityAnalysisRetry({ ...failure, nextRetryAt: new Date(Date.now() + this.config.analysisRetryBackoffMs * 2 ** (claim.analysis.attemptCount - 1)) });
      } catch (leaseError) {
        console.error('Analysis claim no longer writable:', normalizeError(leaseError));
      }
    } finally {
      clearInterval(renew);
      if (renewal) await renewal;
      this.claimControllers.delete(abort);
    }
  }

}

const BACKGROUND_ARTIFACT_SERVICES = new Set<ArtifactPipelineService>();

export function stopArtifactPipelineBackgroundWork(): Promise<void> {
  const stopped = [...BACKGROUND_ARTIFACT_SERVICES].map(service => service.stopBackgroundWork());
  stopNativeProcesses();
  return Promise.allSettled(stopped).then(() => {});
}

export function startArtifactPipelineBackgroundWork(): void {
  for (const service of BACKGROUND_ARTIFACT_SERVICES) {
    service.startBackgroundWork();
  }
}

export class ArtifactPipelineService {
  private readonly storage: LocalArtifactStorage;
  private readonly coordinator: AuthoritativeAnalysisCoordinator;
  private readonly authLimiter: WindowCounter;
  private readonly uploadLimiter: WindowCounter;
  private readonly suiteManifest: SuiteV1Manifest;
  private activeUploads = 0;

  constructor(
    private readonly persistence: ArtifactPipelinePersistence,
    private readonly analyzer: ArtifactAnalyzer,
    private readonly config: ArtifactPipelineConfig,
    suiteManifest: SuiteV1Manifest,
    private readonly onDerivedRecompute: ((payload: DerivedRecomputeHookPayload) => Promise<void> | void) | undefined,
  ) {
    validateArtifactPipelineConfig(config);
    this.storage = new LocalArtifactStorage(config.storage);
    this.coordinator = new AuthoritativeAnalysisCoordinator(persistence, this, config);
    this.authLimiter = new WindowCounter(config.authRateLimitMax, config.authRateLimitWindowMs);
    this.uploadLimiter = new WindowCounter(config.uploadRateLimitMax, config.uploadRateLimitWindowMs);
    this.suiteManifest = suiteManifest;
  }

  stopBackgroundWork(): Promise<void> { return this.coordinator.stop(); }

  startBackgroundWork(): void {
    void this.storage.cleanupAbandonedStaging().catch(error => console.error('Staging cleanup failed:', normalizeError(error)));
    this.coordinator.start();
  }

  async createRun(input: CreateRunRequestInput): Promise<{ bundle: RunArtifactBundle; created: boolean }> {
    if (input.artifact.role !== 'ENCODED') throw new HttpError(400, 'Canonical runs require an ENCODED artifact');
    if (input.artifact.byteSize > this.config.maxArtifactBytes) throw new HttpError(413, 'Artifact exceeds maximum allowed size');
    const admission = await this.admissionBudget();
    const create = async (persistence: ArtifactPipelinePersistence) => {
      const resolvedInput = await this.resolveCreateRunInput(input, persistence);
      return persistence.createOrFetchRun({ ...resolvedInput, admission });
    };
    return this.persistence.withRunCreationTransaction
      ? this.persistence.withRunCreationTransaction(create)
      : create(this.persistence);
  }

  async authorizeUpload(ip: string, benchmarkRunId: string, role: ArtifactRoleValue, body: z.infer<typeof UPLOAD_AUTH_SCHEMA>): Promise<JsonObject> {
    if (!this.authLimiter.check(ip)) {
      throw new HttpError(429, 'Artifact upload authorization rate limit exceeded');
    }
    const bundle = await this.requireBundle(benchmarkRunId, role);
    if (body.byteSize > this.config.maxArtifactBytes) {
      throw new HttpError(413, 'Artifact exceeds maximum allowed size');
    }
    if (body.contentType && !this.config.allowedMimeTypes.has(body.contentType)) {
      throw new HttpError(415, 'Artifact content type is not allowed');
    }
    if (bundle.artifact.storageState === 'RETAINED' || bundle.artifact.storageState === 'VERIFIED' || bundle.artifact.storageState === 'UPLOADED' || bundle.artifact.storageState === 'REJECTED') {
      if (bundle.artifact.sha256 === body.sha256 && bundle.artifact.byteSize === body.byteSize) {
        return {
          uploadRequired: false,
          reason: 'artifact-already-bound',
          ...bundleToResponse(bundle.artifact.storageState === 'UPLOADED' && this.config.autoAnalyzeOnUpload ? await this.queueAuthoritativeAnalysis(bundle, undefined, undefined) : bundle),
        };
      }
      throw new HttpError(409, 'Artifact is already bound to immutable run metadata');
    }
    if (bundle.artifact.sha256 !== body.sha256 || bundle.artifact.byteSize !== body.byteSize) {
      throw new HttpError(409, 'Upload authorization must match immutable artifact metadata');
    }
    await this.persistence.reserveUpload?.(bundle.artifact.id, await this.admissionBudget());

    const existingObject = await this.storage.linkExistingObject(body.sha256, body.byteSize);
    if (existingObject) {
      const uploaded = await this.persistence.markArtifactUploaded({
        artifactId: bundle.artifact.id,
        sha256: body.sha256,
        byteSize: body.byteSize,
        mediaContainer: bundle.artifact.mediaContainer,
        storageProvider: this.config.storage.provider,
        storageBucket: this.config.storage.bucket,
        storageKey: existingObject.key,
        storageUrl: existingObject.absolutePath,
        stateDetails: {
          reusedExistingObject: true,
          authorizedAt: nowIso(),
        },
      });
      const analyzed = this.config.autoAnalyzeOnUpload ? await this.queueAuthoritativeAnalysis(uploaded, undefined, undefined) : uploaded;
      return {
        uploadRequired: false,
        reason: 'deduplicated-by-sha256',
        ...bundleToResponse(analyzed),
      };
    }

    const exp = Date.now() + this.config.uploadTokenTtlMs;
    const token = signUploadToken(buildUploadToken({
      artifactId: bundle.artifact.id,
      benchmarkRunId,
      role,
      sha256: body.sha256,
      byteSize: body.byteSize,
      contentType: body.contentType ?? null,
      exp,
    }), this.config.uploadTokenSecret);
    return {
      uploadRequired: true,
      token,
      expiresAt: new Date(exp).toISOString(),
    };
  }

  async acceptUploadStream(
    ip: string,
    token: string,
    contentType: string | null,
    contentLength: string | null,
    source: NodeJS.ReadableStream,
  ): Promise<RunArtifactBundle> {
    if (!this.uploadLimiter.check(ip)) {
      throw new HttpError(429, 'Artifact upload rate limit exceeded');
    }
    const payload = verifyUploadToken(token, this.config.uploadTokenSecret);
    const exp = Number(payload.exp);
    if (!Number.isFinite(exp) || exp < Date.now()) {
      throw new HttpError(401, 'Artifact upload authorization expired');
    }
    const artifactId = String(payload.artifactId || '');
    const benchmarkRunId = String(payload.benchmarkRunId || '');
    const role = String(payload.role || '');
    const sha256 = String(payload.sha256 || '');
    const byteSize = Number(payload.byteSize);
    const expectedContentType = payload.contentType == null ? null : String(payload.contentType);
    assertArtifactRole(role);
    const bundle = await this.requireBundle(benchmarkRunId, role);
    if (bundle.artifact.id !== artifactId) {
      throw new HttpError(409, 'Upload token scope does not match artifact binding');
    }
    const declaredLength = contentLength == null ? null : Number(contentLength);
    if (declaredLength != null && (!Number.isFinite(declaredLength) || declaredLength < 0)) {
      throw new HttpError(400, 'Artifact upload content-length is invalid');
    }
    if (declaredLength != null && declaredLength !== byteSize) {
      throw new HttpError(400, 'Artifact byte size does not match authorization');
    }
    if (declaredLength != null && declaredLength > this.config.maxArtifactBytes) {
      throw new HttpError(413, 'Artifact exceeds maximum allowed size');
    }
    if (expectedContentType && contentType && expectedContentType !== contentType) {
      throw new HttpError(415, 'Artifact content type does not match authorization');
    }
    if (contentType && !this.config.allowedMimeTypes.has(contentType)) {
      throw new HttpError(415, 'Artifact content type is not allowed');
    }
    if (bundle.artifact.sha256 !== sha256 || bundle.artifact.byteSize !== byteSize) throw new HttpError(409, 'Upload token conflicts with immutable artifact');
    // Already published retries consume/verify the bounded body, but cannot mutate state or enqueue again.
    const alreadyPublished = bundle.artifact.storageState !== 'PENDING';
    if (!alreadyPublished) await this.persistence.reserveUpload?.(artifactId, await this.admissionBudget());
    const uploadLeaseToken = crypto.randomUUID();
    const uploadDeadlineMs = Number(process.env.ARTIFACT_UPLOAD_DEADLINE_MS || 300_000);
    let remainingUploadMs = uploadDeadlineMs;
    if (this.persistence.claimUploadSlot) {
      const deadline = await this.persistence.claimUploadSlot(artifactId, uploadLeaseToken, new Date(Date.now() + uploadDeadlineMs), this.config.maxConcurrentUploads);
      if (!deadline) throw new HttpError(503, 'Artifact upload concurrency limit exceeded');
      remainingUploadMs = deadline.getTime() - Date.now();
      if (remainingUploadMs <= 0) { await this.persistence.releaseUploadSlot?.(artifactId, uploadLeaseToken); throw new HttpError(503, 'Upload claim expired before body processing'); }
    } else if (this.activeUploads >= this.config.maxConcurrentUploads) throw new HttpError(503, 'Artifact upload concurrency limit exceeded');
    this.activeUploads += 1;
    const uploadAbort = new AbortController();
    const uploadTimer = setTimeout(() => uploadAbort.abort(), remainingUploadMs);
    uploadTimer.unref();
    try {
      if (alreadyPublished) {
        let observed = 0;
        const hash = crypto.createHash('sha256');
        await pipelineAsync(source, new Writable({ write(chunk, _encoding, callback) {
          observed += chunk.length;
          if (observed > byteSize) { callback(new HttpError(400, 'Artifact byte size exceeds authorization')); return; }
          hash.update(chunk); callback();
        } }), { signal: uploadAbort.signal });
        if (observed !== byteSize || hash.digest('hex') !== sha256) throw new HttpError(400, 'Artifact sha256 or size does not match authorization');
        const current = await this.requireBundle(benchmarkRunId, role);
        return current.artifact.storageState === 'UPLOADED' && this.config.autoAnalyzeOnUpload ? await this.queueAuthoritativeAnalysis(current, undefined, undefined) : current;
      }
      let stored: StoredObjectReference;
      try {
        stored = await this.storage.publishObjectStream({
          expectedSha256: sha256,
          expectedSize: byteSize,
          maxBytes: this.config.maxArtifactBytes,
          source,
          signal: uploadAbort.signal,
          ...(this.config.validateMediaBeforePublish && !alreadyPublished ? {
            validateStagedObject: async (filePath: string) => {
              try {
                validateProbeAgainstRun(bundle, await nativeProcessSignal.run(uploadAbort.signal, () => probeMedia(filePath)));
              } catch (error) {
                throw new HttpError(400, `Artifact media contract validation failed: ${normalizeError(error)}`);
              }
            },
          } : {}),
        });
      } catch (error) {
        const message = normalizeError(error);
        if (alreadyPublished) throw error;
        if (error instanceof HttpError && error.statusCode === 400 && message.includes('media contract')) {
          await this.persistence.markArtifactState({
            artifactId,
            uploadLeaseToken,            storageState: 'REJECTED',
            stateReason: message,
            stateDetails: {
              failedAt: nowIso(),
              phase: 'upload',
              quarantineKey: path.join('.quarantine', sha256),
            },
          });
        } else {
          await this.persistence.markArtifactState({
            artifactId,
            uploadLeaseToken,            storageState: 'PENDING',
            stateReason: message,
            stateDetails: {
              failedAt: nowIso(),
              phase: 'upload',
              retryable: true,
            },
          });
        }
        throw error;
      }
      const uploaded = await this.persistence.markArtifactUploaded({
        artifactId,
        uploadLeaseToken,
        sha256,
        byteSize: stored.observedBytes,
        mediaContainer: bundle.artifact.mediaContainer,
        storageProvider: this.config.storage.provider,
        storageBucket: this.config.storage.bucket,
        storageKey: stored.key,
        storageUrl: stored.absolutePath,
        stateDetails: {
          uploadedAt: nowIso(),
          contentType,
          deduplicated: stored.deduplicated,
        },
      });
      return await this.config.autoAnalyzeOnUpload ? this.queueAuthoritativeAnalysis(uploaded, undefined, undefined) : uploaded;
    } finally {
      clearTimeout(uploadTimer);
      this.activeUploads = Math.max(0, this.activeUploads - 1);
      await this.persistence.releaseUploadSlot?.(artifactId, uploadLeaseToken);
    }
  }

  async queueAuthoritativeAnalysis(
    bundleOrRunId: RunArtifactBundle | string,
    requestedAnalysisWorkerVersion: string | null | undefined,
    requestedMetricModelId: string | null | undefined,
    operatorAudit?: { operator: string; reason: string },
  ): Promise<RunArtifactBundle> {
    const bundle = typeof bundleOrRunId === 'string'
      ? await this.requireBundle(bundleOrRunId, 'ENCODED')
      : bundleOrRunId;
    const artifactPath = bundle.artifact.storageUrl;
    if (!artifactPath) {
      throw new HttpError(409, 'Artifact has not been uploaded to object storage');
    }
    const targetWorkerVersion = this.config.analyzerVersion;
    const targetMetricModelId = deriveMetricModelFallback(bundle);
    if ((requestedAnalysisWorkerVersion && requestedAnalysisWorkerVersion !== targetWorkerVersion) || (requestedMetricModelId && requestedMetricModelId !== targetMetricModelId)) throw new HttpError(409, 'Analysis identity must match installed server worker and model');
    const existing = await this.persistence.getQualityAnalysis(bundle.run.id, targetMetricModelId, targetWorkerVersion);
    if (existing && existing.status !== 'FAILED' && existing.status !== 'PENDING') {
      return bundle;
    }
    const queued = await this.persistence.ensureQualityAnalysisQueued({
      benchmarkRunId: bundle.run.id,
      artifactId: bundle.artifact.id,
      metricModelId: targetMetricModelId,
      analysisWorkerVersion: targetWorkerVersion,
      maxAttempts: this.config.analysisMaxAttempts,
      maxPendingAnalyses: this.config.maxPendingAnalyses,
      ...(operatorAudit ? { operatorAudit } : {}),
    });
    this.coordinator.kick();
    return queued;
  }

  async retryDerivedRecomputes(): Promise<void> {
    if (this.config.autoAnalyzeOnUpload && this.persistence.listUnanalyzedUploads) {
      for (const bundle of await this.persistence.listUnanalyzedUploads()) {
        try { await this.queueAuthoritativeAnalysis(bundle, undefined, undefined); }
        catch (error) { if (error instanceof HttpError && error.statusCode === 503) break; throw error; }
      }
    }
    if (this.onDerivedRecompute) await this.persistence.retryDerivedRecomputes?.(this.onDerivedRecompute);
  }

  async processQueuedAnalysis(bundle: RunArtifactBundle, analysis: StoredQualityAnalysis): Promise<RunArtifactBundle> {
    const artifactPath = bundle.artifact.storageUrl;
    if (!artifactPath) {
      throw new HttpError(409, 'Artifact has not been uploaded to object storage');
    }
    const result = applyReportedMeasurementValidity(await this.analyzer.analyze({
      bundle,
      artifactPath,
      requestedAnalysisWorkerVersion: analysis.analysisWorkerVersion,
      requestedMetricModelId: analysis.metricModelId,
    }), bundle.run.preRunEnvironmentCheck);
    if (nativeProcessSignal.getStore()?.aborted) throw new Error('Analysis claim cancelled before completion');
    if (result.metricModelId !== analysis.metricModelId || result.analysisWorkerVersion !== analysis.analysisWorkerVersion) throw new Error('Analyzer returned incompatible authority identity');
    const saved = await this.persistence.saveAuthoritativeAnalysis({
      benchmarkRunId: bundle.run.id,
      artifactId: bundle.artifact.id,
      analysisId: analysis.id,
      leaseToken: analysis.leaseToken,
      result,
    });
    if (this.onDerivedRecompute) {
      try {
      await this.onDerivedRecompute({
        benchmarkRunId: bundle.run.id,
        artifactId: bundle.artifact.id,
        metricModelId: result.metricModelId,
        analysisWorkerVersion: result.analysisWorkerVersion,
      });
      await this.persistence.completeDerivedRecompute?.(analysis.id, saved.qualityAnalyses.find(a => a.id === analysis.id)!.updatedAt);
      } catch (error) { await this.persistence.completeDerivedRecompute?.(analysis.id, saved.qualityAnalyses.find(a => a.id === analysis.id)!.updatedAt, normalizeError(error)); }
    }
    return saved;
  }

  async getBundle(benchmarkRunId: string, role: ArtifactRoleValue): Promise<RunArtifactBundle | null> {
    return await this.persistence.getRunArtifact(benchmarkRunId, role);
  }

  private async requireBundle(benchmarkRunId: string, role: ArtifactRoleValue): Promise<RunArtifactBundle> {
    const bundle = await this.persistence.getRunArtifact(benchmarkRunId, role);
    if (!bundle) {
      throw new HttpError(404, `Benchmark run ${benchmarkRunId} with artifact role ${role} was not found`);
    }
    return bundle;
  }

  private async admissionBudget(): Promise<AdmissionBudget> {
    const disk = await this.storage.inspectCapacity();
    return { maxPendingArtifacts: this.config.maxPendingArtifacts, maxPendingAnalyses: this.config.maxPendingAnalyses,
      storageQuotaBytes: this.config.storageQuotaBytes, storageReserveBytes: this.config.storageReserveBytes,
      availableBytes: disk.availableBytes, reservationMs: Number(process.env.ARTIFACT_RESERVATION_MS || 900_000) };
  }

  async operatorRequeueArtifact(benchmarkRunId: string, role: ArtifactRoleValue, audit: { operator: string; reason: string }): Promise<RunArtifactBundle> {
    if (role !== 'ENCODED') throw new HttpError(400, 'Only encoded artifacts support operator requeue');
    const bundle = await this.requireBundle(benchmarkRunId, role);
    if (bundle.artifact.storageState !== 'REJECTED') throw new HttpError(409, 'Only REJECTED artifacts can be requeued by an operator');
    return await this.persistence.requeueRejectedArtifact({ artifactId: bundle.artifact.id, operator: audit.operator, reason: audit.reason });
  }

  private async resolveCreateRunInput(input: CreateRunRequestInput, persistence: ArtifactPipelinePersistence): Promise<CreateRunInput> {
    const canonicalBenchmarkProtocol = assertCanonicalProtocolRules(input.benchmarkProtocol, this.suiteManifest.suiteVersion);
    const benchmarkProtocol = await persistence.resolveOrBootstrapBenchmarkProtocol(canonicalBenchmarkProtocol);
    if (benchmarkProtocol.state && benchmarkProtocol.state !== 'ACTIVE') {
      throw new HttpError(409, `Benchmark protocol ${benchmarkProtocol.protocolVersion} is not active`);
    }

    const clip = this.resolveSuiteClip(input.testClip);
    if (benchmarkProtocol.sourceSuiteVersion !== clip.suiteVersion) {
      throw new HttpError(409, `Benchmark protocol suite ${benchmarkProtocol.sourceSuiteVersion} is incompatible with clip suite ${clip.suiteVersion}`);
    }
    const testClip = await persistence.upsertCanonicalTestClip(
      buildSuiteTestClipRecordInput(this.suiteManifest, clip.entry),
    );
    if (input.workloadId && input.workloadId !== testClip.workloadId) {
      throw new HttpError(409, `Declared workloadId ${input.workloadId} does not match canonical clip workload ${testClip.workloadId}`);
    }
    if (input.testClip.workloadId && input.testClip.workloadId !== testClip.workloadId) {
      throw new HttpError(409, `Declared testClip workloadId ${input.testClip.workloadId} does not match canonical clip workload ${testClip.workloadId}`);
    }

    const recipe = await persistence.resolveOrBootstrapRecipe(input.recipe);
    const environment = await persistence.resolveOrBootstrapEnvironment(input.environment);
    if (!environment.clientVersion) {
      throw new HttpError(409, 'Resolved environment is missing canonical clientVersion');
    }
    assertClientVersionMeetsMinimum(environment.clientVersion, benchmarkProtocol.minimumClientVersion);
    assertMetricModelCompatibility(input.expectedMetricModelId ?? null, testClip);

    validateCanonicalTiming(input, testClip);
    let preRunEnvironmentCheck = input.preRunEnvironmentCheck;
    try {
      const nested = receiptFromRun(input);
      const group = parseMeasurementGroupReceipt(input.measurementGroup ?? nested, input);
      if (input.measurementGroup != null && nested != null && canonicalJsonString(input.measurementGroup as never) !== canonicalJsonString(nested as never)) throw new Error('Conflicting measurement group receipt copies');
      if (group) preRunEnvironmentCheck = { ...(asJsonObject(input.preRunEnvironmentCheck) ?? {}), measurementGroup: group };
    } catch (error) { throw new HttpError(400, `Invalid measurement group receipt: ${normalizeError(error)}`); }
    let energyDomains: ReturnType<typeof normalizeEnergyDomains>;
    let decodeBenchmark: ReturnType<typeof normalizeDecodeBenchmark>;
    try {
      energyDomains = normalizeEnergyDomains({
        measurements: (input.energyDomains ?? null) as readonly EnergyDomainInput[] | null,
        sourceFrameCount: input.sourceFrameCount ?? null,
        sourceDurationSeconds: input.sourceFrameCount && input.sourceFps
          ? input.sourceFrameCount / input.sourceFps
          : null,
      });
      decodeBenchmark = normalizeDecodeBenchmark(
        (input.decodeBenchmark ?? null) as DecodeBenchmarkInput | null,
      );
    } catch (error) {
      throw new HttpError(400, `Invalid telemetry evidence: ${normalizeError(error)}`);
    }

    return {
      benchmarkProtocolId: benchmarkProtocol.id,
      testClipId: testClip.id,
      workloadId: testClip.workloadId,
      recipeId: recipe.id,
      environmentId: environment.id,
      payloadHash: input.payloadHash,
      inputHash: input.inputHash ?? null,
      physicalSourceId: input.physicalSourceId ?? null,
      encodeTimerBoundary: input.encodeTimerBoundary ?? null,
      campaignId: input.campaignId ?? null,
      repetitionGroupId: input.repetitionGroupId ?? null,
      repetitionIndex: input.repetitionIndex ?? null,
      encodeWallTimeMs: input.encodeWallTimeMs ?? null,
      encodeFps: input.encodeFps ?? null,
      sourceFps: input.sourceFps ?? null,
      realTimeRatio: input.realTimeRatio ?? null,
      sourceFrameCount: input.sourceFrameCount ?? null,
      encodedFrameCount: input.encodedFrameCount ?? null,
      telemetry: input.telemetry,
      telemetrySources: input.telemetrySources,
      telemetryMissing: input.telemetryMissing,
      energyDomains,
      decodeBenchmark,
      preRunEnvironmentCheck,
      ffmpegProgressTelemetry: input.ffmpegProgressTelemetry,
      clientQualityDebug: input.clientQualityDebug,
      artifact: {
        role: input.artifact.role,
        sha256: input.artifact.sha256,
        byteSize: input.artifact.byteSize,
        mediaContainer: input.artifact.mediaContainer ?? null,
      },
    };
  }

  private resolveSuiteClip(input: TestClipBootstrapInput): { suiteVersion: string; entry: SuiteV1Manifest['clips'][number] } {
    if (input.suiteId !== this.suiteManifest.suiteId) {
      throw new HttpError(409, `Suite ${input.suiteId} is not the authoritative canonical suite ${this.suiteManifest.suiteId}`);
    }
    if (input.suiteVersion !== this.suiteManifest.suiteVersion) {
      throw new HttpError(409, `Suite version ${input.suiteVersion} is incompatible with canonical suite ${this.suiteManifest.suiteVersion}`);
    }
    const byClipKey = input.clipKey
      ? this.suiteManifest.clips.find((clip) => clip.id === input.clipKey)
      : null;
    const bySha = input.sha256
      ? this.suiteManifest.clips.find((clip) => clip.sha256 === input.sha256)
      : null;
    const resolved = byClipKey ?? bySha ?? null;
    if (!resolved) {
      throw new HttpError(404, 'Canonical suite clip could not be resolved by clipKey or sha256');
    }
    if (input.sha256 && resolved.sha256 !== input.sha256) throw new HttpError(409, 'Declared sha256 does not match canonical clip');
    if (byClipKey && bySha && byClipKey.id !== bySha.id) {
      throw new HttpError(409, 'clipKey and sha256 resolve to different canonical suite clips');
    }
    return {
      suiteVersion: this.suiteManifest.suiteVersion,
      entry: resolved,
    };
  }
}

export function validateCanonicalTiming(input: CreateRunRequestInput, clip: StoredTestClip): void {
  if (input.encodeTimerBoundary !== SERVER_ENCODE_TIMER_BOUNDARY) throw new HttpError(409, 'Corrected encode timer boundary is required');
  if (!input.physicalSourceId || input.physicalSourceId.length < 16) throw new HttpError(400, 'Persistent physicalSourceId is required');
  if (input.inputHash !== clip.sha256) throw new HttpError(409, 'inputHash does not match canonical source');
  const fps = clip.frameRateNumerator / clip.frameRateDenominator;
  if (input.sourceFrameCount !== clip.exactFrameCount || input.encodedFrameCount !== clip.exactFrameCount) throw new HttpError(400, 'Source and encoded frame counts must match complete canonical workload');
  if (!Number.isFinite(input.sourceFps) || Math.abs(input.sourceFps! - fps) > 1e-7) throw new HttpError(400, 'sourceFps does not match canonical cadence');
  if (!Number.isFinite(input.encodeWallTimeMs) || input.encodeWallTimeMs! <= 0 || input.encodeWallTimeMs! > 86_400_000) throw new HttpError(400, 'encodeWallTimeMs must be positive finite milliseconds within 24 hours');
  const expectedFps = clip.exactFrameCount * 1000 / input.encodeWallTimeMs!;
  const expectedRatio = clip.exactDurationSeconds * 1000 / input.encodeWallTimeMs!;
  for (const [label, actual, expected] of [['encodeFps', input.encodeFps, expectedFps], ['realTimeRatio', input.realTimeRatio, expectedRatio]] as const) {
    if (!Number.isFinite(actual) || actual! <= 0 || Math.abs(actual! - expected) > Math.max(0.001, expected * 0.002)) throw new HttpError(400, `${label} contradicts the canonical frame/time tuple`);
  }
}

function deriveMetricModelFallback(bundle: RunArtifactBundle): string {
  const source = {
    width: bundle.run.testClip.width,
    height: bundle.run.testClip.height,
    frameRate: bundle.run.testClip.frameRateNumerator / bundle.run.testClip.frameRateDenominator,
    dynamicRange: 'sdr' as const,
  };
  const modelPath = fileURLToPath(new URL(`../../resources/vmaf/${VMAF_MODEL_FILENAME}`, import.meta.url));
  return resolveQualityAnalysisExecutionPlan(source, modelPath).metricModelId;
}

class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

function serializeError(error: unknown): { status: number; body: JsonObject } {
  if (['P2024', 'P2028', 'P2034'].includes(String((error as { code?: unknown } | null)?.code ?? ''))) return { status: 503, body: { error: 'Database admission is busy; retry the identical request' } };
  if (error instanceof z.ZodError) {
    return {
      status: 400,
      body: {
        error: 'Invalid payload',
        details: error.flatten(),
      },
    };
  }
  if (error instanceof HttpError) {
    return {
      status: error.statusCode,
      body: { error: error.message },
    };
  }
  console.error('Artifact pipeline request failed:', normalizeError(error));
  return {
    status: 500,
    body: {
      error: 'Internal Server Error',
    },
  };
}

function sendJson(res: express.Response, status: number, body: JsonObject, closeConnection = false): void {
  const payload = JSON.stringify(body);
  res.status(status);
  res.type('application/json');
  if (closeConnection) {
    res.set('connection', 'close');
  }
  res.set('content-length', String(Buffer.byteLength(payload)));
  res.end(payload);
}

function transformConstantsFromScoreContext(value: unknown): {
  qualityExponent?: number;
  speedCurveRate?: number;
  speedSaturationRealtime?: number;
} {
  const object = asJsonObject(value);
  return {
    ...(typeof object?.qualityExponent === 'number' ? { qualityExponent: object.qualityExponent } : {}),
    ...(typeof object?.speedCurveRate === 'number' ? { speedCurveRate: object.speedCurveRate } : {}),
    ...(typeof object?.speedSaturationRealtime === 'number' ? { speedSaturationRealtime: object.speedSaturationRealtime } : {}),
  };
}

export function createDefaultDerivedRecomputeCallback(rootClient: PrismaClient, env: NodeJS.ProcessEnv = process.env) {
  return async (payload: DerivedRecomputeHookPayload): Promise<void> => {
    const active = loadActiveRecommendationContextIdentity(env);
    if (!active || active.qualityModelId !== payload.metricModelId) return;
    await rootClient.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock($1)', 714555);
      const client = tx as unknown as PrismaClient;
      const triggerRun = await client.benchmarkRun.findUnique({
        where: { id: payload.benchmarkRunId },
        include: {
          benchmarkProtocol: true,
          testClip: true,
          recipe: true,
          environment: true,
        },
      });
      if (!triggerRun || triggerRun.benchmarkProtocol.protocolVersion !== active.benchmarkProtocolVersion || triggerRun.benchmarkProtocol.sourceSuiteVersion !== active.sourceSuiteVersion) return;

      const scoreContexts = await client.scoreContext.findMany({
        where: {
          benchmarkProtocolId: triggerRun.benchmarkProtocolId,
          workloadId: triggerRun.workloadId,
          qualityModelId: payload.metricModelId,
          contextVersion: active.contextVersion,
          formulaVersion: active.formulaVersion,
          referenceFrontier: { path: ['contextHash'], equals: active.hash },
        },
        orderBy: { updatedAt: 'desc' },
      });
      if (!scoreContexts.length) return;

      if (triggerRun.benchmarkProtocol.protocolVersion !== '7.1') {
        // Legacy membership certificates carry IDs, not value digests. Hold source
        // scoring rows before reading values so direct SQL edits cannot overtake
        // publication. Pending/invalid cleanup owns QA before Run; those rows do
        // not contribute PL and must remain outside this Run-before-QA lock set.
        // Invalidation triggers write only DerivedResult and never acquire our global
        // publication lock or sibling source rows.
        await tx.$queryRaw(Prisma.sql`SELECT r.id FROM "BenchmarkRun" r WHERE
          r."benchmarkProtocolId" = ${triggerRun.benchmarkProtocolId} AND r."workloadId" = ${triggerRun.workloadId}
          AND r."recipeId" = ${triggerRun.recipeId} AND r."environmentId" = ${triggerRun.environmentId}
          AND r.status IN ('ACCEPTED', 'SUSPECT')
          AND EXISTS (SELECT 1 FROM "QualityAnalysis" completed WHERE completed."benchmarkRunId" = r.id AND completed.status IN ('COMPLETE', 'SUSPECT', 'REJECTED'))
          ORDER BY r.id FOR NO KEY UPDATE`);
        await tx.$queryRaw(Prisma.sql`SELECT a.id FROM "QualityAnalysis" a JOIN "BenchmarkRun" r ON r.id = a."benchmarkRunId" WHERE
          a."metricModelId" = ${payload.metricModelId} AND r."benchmarkProtocolId" = ${triggerRun.benchmarkProtocolId}
          AND r."workloadId" = ${triggerRun.workloadId} AND r."recipeId" = ${triggerRun.recipeId} AND r."environmentId" = ${triggerRun.environmentId}
          AND r.status IN ('ACCEPTED', 'SUSPECT')
          AND EXISTS (SELECT 1 FROM "QualityAnalysis" completed WHERE completed."benchmarkRunId" = r.id AND completed.status IN ('COMPLETE', 'SUSPECT', 'REJECTED'))
          ORDER BY a.id FOR NO KEY UPDATE OF a`);
      }

      const analyses = await client.qualityAnalysis.findMany({
        where: {
          metricModelId: payload.metricModelId,
          benchmarkRun: {
            benchmarkProtocolId: triggerRun.benchmarkProtocolId,
            workloadId: triggerRun.workloadId,
            recipeId: triggerRun.recipeId,
            environmentId: triggerRun.environmentId,
          },
        },
        include: {
          benchmarkRun: true,
          artifact: true,
          evidenceReviews: true,
        },
        orderBy: [
          { createdAt: 'desc' }, { id: 'desc' },
        ],
      });

      const latestPerRun = new Map<string, typeof analyses[number]>();
      for (const analysis of analyses) {
        if (!latestPerRun.has(analysis.benchmarkRunId)) {
          latestPerRun.set(analysis.benchmarkRunId, analysis);
        }
      }

      const verifyGroup = createMeasurementGroupVerifier(tx, { metricModelId: payload.metricModelId });
      const aggregateAnalyses = await Promise.all([...latestPerRun.values()].map(async (analysis) => {
        const effective = applyEffectiveReview({ runStatus: analysis.benchmarkRun.status, analysisStatus: analysis.status,
          artifactState: analysis.artifact?.storageState ?? 'PENDING', analysisId: analysis.id, reviews: analysis.evidenceReviews });
        return ({
        measurementGroup: await verifyGroup(analysis.benchmarkRun),
        qualityAnalysisId: analysis.id,
        analysisWorkerVersion: analysis.analysisWorkerVersion,
        benchmarkRunId: analysis.benchmarkRunId,
        benchmarkRunStatus: (effective.eligible ? effective.runStatus : (effective.runStatus === 'ACCEPTED' ? 'SUSPECT' : effective.runStatus)) as BenchmarkRunStatusValue,
        qualityAnalysisStatus: effective.analysisStatus as QualityAnalysisStatusValue,
        encodeFps: analysis.benchmarkRun.encodeFps,
        sourceFps: analysis.benchmarkRun.sourceFps,
        videoBitrateBps: analysis.videoBitrateBps,
        fileSizeBytes: analysis.fileSizeBytes,
        vmafMean: analysis.vmafMean,
        vmafP5: analysis.vmafP5,
        repetitionGroupId: analysis.benchmarkRun.repetitionGroupId,
        campaignId: analysis.benchmarkRun.campaignId,
        physicalSourceId: analysis.benchmarkRun.physicalSourceId ?? null,
        machineKey: analysis.benchmarkRun.physicalSourceId ?? null,
        contributorKey: null,
      }); }));

      for (const scoreContext of scoreContexts) {
        const transform = transformConstantsFromScoreContext(scoreContext.transformConstants);
        await persistDerivedResultAggregate(client, {
          identity: {
            kind: 'workload',
            benchmarkProtocolId: triggerRun.benchmarkProtocolId,
            protocolVersion: triggerRun.benchmarkProtocol.protocolVersion,
            sourceSuiteVersion: triggerRun.benchmarkProtocol.sourceSuiteVersion,
            workloadId: triggerRun.workloadId,
            testClipId: triggerRun.testClipId,
            recipeId: triggerRun.recipeId,
            recipeFingerprint: triggerRun.recipe.fingerprint,
            environmentId: triggerRun.environmentId,
            environmentFingerprint: triggerRun.environment.fingerprint,
            scoreContextId: scoreContext.id,
            scoreContextVersion: scoreContext.contextVersion,
            qualityModelId: scoreContext.qualityModelId,
            formulaVersion: scoreContext.formulaVersion,
          },
          scoreContext: {
            workloadId: scoreContext.workloadId,
            workloadReferenceBitrateBps: scoreContext.workloadReferenceBitrateBps,
            scoreFormulaVersion: '7.0',
            ...transform,
          },
          evidencePolicy: loadRecommendationEvidencePolicyForContext({ ...scoreContext, benchmarkProtocol: triggerRun.benchmarkProtocol }, env),
          analyses: aggregateAnalyses,
        });

        await persistGeneralDerivedResultFromWorkloadEvidence(client as unknown as Parameters<typeof persistGeneralDerivedResultFromWorkloadEvidence>[0], {
          benchmarkProtocolId: triggerRun.benchmarkProtocolId,
          protocolVersion: triggerRun.benchmarkProtocol.protocolVersion,
          sourceSuiteVersion: triggerRun.benchmarkProtocol.sourceSuiteVersion,
          contextVersion: scoreContext.contextVersion,
          formulaVersion: scoreContext.formulaVersion,
          qualityModelId: scoreContext.qualityModelId,
          recipeId: triggerRun.recipeId,
          recipeFingerprint: triggerRun.recipe.fingerprint,
          environmentId: triggerRun.environmentId,
          environmentFingerprint: triggerRun.environment.fingerprint,
        });
      }
    }, { timeout: 120_000, maxWait: 120_000 });
  };
}

export function createArtifactPipelineRouter(options: ArtifactPipelineOptions = {}): Router {
  const config = mergeArtifactPipelineConfig(options.config);
  const persistence = options.persistence ?? createPrismaArtifactPipelinePersistence(prisma, config);
  const analyzer = options.analyzer ?? new FfmpegArtifactAnalyzer(config.analyzerVersion);
  const suiteManifest = options.suiteManifest == null
    ? loadAuthoritativeSuiteManifest()
    : parseSuiteManifest(options.suiteManifest, 'artifact pipeline suite manifest');
  const onDerivedRecompute = options.onDerivedRecompute ?? createDefaultDerivedRecomputeCallback(prisma);
  const service = new ArtifactPipelineService(persistence, analyzer, config, suiteManifest, onDerivedRecompute);
  BACKGROUND_ARTIFACT_SERVICES.add(service);
  const router = Router();

  router.get('/v7/compatibility', async (_req, res) => {
    try {
      if (!persistence.getCompatibilityProtocols) throw new Error('Compatibility state is unavailable');
      const active = await persistence.getCompatibilityProtocols();
      const compatible = active.length === 0 || (active.length === 1 && active.every(protocol =>
        protocol.state === 'ACTIVE'
        && protocol.protocolVersion === SERVER_CANONICAL_PROTOCOL_VERSION
        && protocol.sourceSuiteVersion === SUITE_V1_VERSION
        && protocol.minimumClientVersion === SERVER_CANONICAL_MINIMUM_CLIENT_VERSION
        && protocol.metricWorkerVersion === DEFAULT_ANALYZER_VERSION
        && canonicalJsonString(protocol.canonicalRecipeRules as JsonValue) === canonicalJsonString(SERVER_CANONICAL_RECIPE_RULES)
        && canonicalJsonString(protocol.canonicalOutputRules as JsonValue) === canonicalJsonString(SERVER_CANONICAL_OUTPUT_RULES)));
      if (!compatible) return res.status(409).json({ error: 'collection_protocol_activation_required' });
      const pack = JSON.parse(await readFile(new URL('suite-pack.json', SUITE_V1_MANIFEST_PATH), 'utf8'));
      res.json({ protocolVersion: SERVER_CANONICAL_PROTOCOL_VERSION,
        minimumClientVersion: SERVER_CANONICAL_MINIMUM_CLIENT_VERSION, encodeTimerBoundary: SERVER_ENCODE_TIMER_BOUNDARY,
        sourceSuiteVersion: SUITE_V1_VERSION, suiteFingerprint: pack.suiteFingerprint,
        activeProtocolId: active[0]?.id ?? null });
    } catch {
      res.status(503).json({ error: 'compatibility_state_unavailable' });
    }
  });

  router.post('/v7/benchmark-runs', async (req, res) => {
    try {
      const input = RUN_CREATE_SCHEMA.parse(req.body);
      const normalizedInput: CreateRunRequestInput = {
        benchmarkProtocol: input.benchmarkProtocol,
        testClip: {
          suiteId: input.testClip.suiteId,
          suiteVersion: input.testClip.suiteVersion,
          clipKey: input.testClip.clipKey ?? null,
          sha256: input.testClip.sha256 ?? null,
          workloadId: input.testClip.workloadId ?? null,
        },
        recipe: input.recipe,
        environment: input.environment,
        payloadHash: input.payloadHash,
        workloadId: input.workloadId ?? null,
        expectedMetricModelId: input.expectedMetricModelId ?? null,
        inputHash: input.inputHash ?? null,
        physicalSourceId: input.physicalSourceId ?? null,
        encodeTimerBoundary: input.encodeTimerBoundary ?? null,
        campaignId: input.campaignId ?? null,
        repetitionGroupId: input.repetitionGroupId ?? null,
        repetitionIndex: input.repetitionIndex ?? null,
        encodeWallTimeMs: input.encodeWallTimeMs ?? null,
        encodeFps: input.encodeFps ?? null,
        sourceFps: input.sourceFps ?? null,
        realTimeRatio: input.realTimeRatio ?? null,
        sourceFrameCount: input.sourceFrameCount ?? null,
        encodedFrameCount: input.encodedFrameCount ?? null,
        telemetry: input.telemetry,
        telemetrySources: input.telemetrySources,
        telemetryMissing: input.telemetryMissing,
        energyDomains: input.energyDomains,
        decodeBenchmark: input.decodeBenchmark,
        preRunEnvironmentCheck: input.preRunEnvironmentCheck,
        measurementGroup: input.measurementGroup,
        ffmpegProgressTelemetry: input.ffmpegProgressTelemetry,
        clientQualityDebug: input.clientQualityDebug,
        artifact: {
          role: input.artifact.role,
          sha256: input.artifact.sha256,
          byteSize: input.artifact.byteSize,
          mediaContainer: input.artifact.mediaContainer ?? null,
        },
      };
      const created = await service.createRun(normalizedInput);
      res.status(created.created ? 201 : 200).json({
        created: created.created,
        ...bundleToResponse(created.bundle),
      });
    } catch (error) {
      const serialized = serializeError(error);
      if ([429, 503, 507].includes(serialized.status)) res.setHeader('Retry-After', '30');
      res.status(serialized.status).json(serialized.body);
    }
  });

  router.post('/v7/benchmark-runs/:benchmarkRunId/artifacts/:role/upload-authorizations', async (req, res) => {
    try {
      const payload = UPLOAD_AUTH_SCHEMA.parse(req.body);
      const role = String(req.params.role || '');
      assertArtifactRole(role);
      const response = await service.authorizeUpload(requestIp(req), String(req.params.benchmarkRunId), role, payload);
      res.setHeader('Cache-Control', 'no-store');
      res.json(response);
    } catch (error) {
      const serialized = serializeError(error);
      if ([429, 503, 507].includes(serialized.status)) res.setHeader('Retry-After', '30');
      res.status(serialized.status).json(serialized.body);
    }
  });

  router.put('/v7/artifact-uploads/:token', async (req, res) => {
    try {
      const bundle = await service.acceptUploadStream(
        requestIp(req),
        String(req.params.token),
        req.get('content-type') ?? null,
        req.get('content-length') ?? null,
        req,
      );
      sendJson(res, config.autoAnalyzeOnUpload ? 202 : 200, bundleToResponse(bundle), true);
    } catch (error) {
      const serialized = serializeError(error);
      if ([429, 503, 507].includes(serialized.status)) res.setHeader('Retry-After', '30');
      sendJson(res, serialized.status, serialized.body, true);
    }
  });

  router.post('/v7/benchmark-runs/:benchmarkRunId/artifacts/:role/reanalyze', requireOperator, async (req, res) => {
    try {
      const role = String(req.params.role || '');
      assertArtifactRole(role);
      if (role !== 'ENCODED') {
        throw new HttpError(400, 'Only encoded artifacts support authoritative reanalysis');
      }
      const payload = REANALYZE_SCHEMA.parse(req.body ?? {});
      const bundle = await service.queueAuthoritativeAnalysis(
        String(req.params.benchmarkRunId),
        payload.analysisWorkerVersion,
        payload.metricModelId,
        { operator: operatorIdentity(req), reason: payload.reason },
      );
      res.status(202).json(bundleToResponse(bundle));
    } catch (error) {
      const serialized = serializeError(error);
      if ([429, 503, 507].includes(serialized.status)) res.setHeader('Retry-After', '30');
      res.status(serialized.status).json(serialized.body);
    }
  });

  router.post('/v7/benchmark-runs/:benchmarkRunId/artifacts/:role/operator-requeue', requireOperator, async (req, res) => {
    try {
      const role = String(req.params.role || '');
      assertArtifactRole(role);
      const payload = REQUEUE_SCHEMA.parse(req.body ?? {});
      const bundle = await service.operatorRequeueArtifact(
        String(req.params.benchmarkRunId),
        role,
        { operator: operatorIdentity(req), reason: payload.reason },
      );
      res.status(202).json(bundleToResponse(bundle));
    } catch (error) {
      const serialized = serializeError(error);
      if ([429, 503, 507].includes(serialized.status)) res.setHeader('Retry-After', '30');
      res.status(serialized.status).json(serialized.body);
    }
  });

  router.get('/v7/benchmark-runs/:benchmarkRunId/artifacts/:role', async (req, res) => {
    try {
      const role = String(req.params.role || '');
      assertArtifactRole(role);
      const bundle = await service.getBundle(String(req.params.benchmarkRunId), role);
      if (!bundle) {
        throw new HttpError(404, 'Artifact not found');
      }
      res.json(bundleToResponse(bundle));
    } catch (error) {
      const serialized = serializeError(error);
      if ([429, 503, 507].includes(serialized.status)) res.setHeader('Retry-After', '30');
      res.status(serialized.status).json(serialized.body);
    }
  });

  router.get('/v7/benchmark-runs/:benchmarkRunId/artifacts/:role/analysis-status', async (req, res) => {
    try {
      const role = String(req.params.role || '');
      assertArtifactRole(role);
      const bundle = await service.getBundle(String(req.params.benchmarkRunId), role);
      if (!bundle) {
        throw new HttpError(404, 'Artifact not found');
      }
      res.json({
        artifactId: bundle.artifact.id,
        benchmarkRunId: bundle.run.id,
        artifactStorageState: bundle.artifact.storageState,
        benchmarkRunStatus: bundle.run.status,
        benchmarkRunStatusReason: bundle.run.statusReason,
        // F4: minimal immutable payload/artifact identity so a client can
        // prove the server still retains THIS artifact for THIS payload
        // (metadata-only reconciliation) without re-uploading bytes.
        payloadHash: bundle.run.payloadHash,
        artifactSha256: bundle.artifact.sha256,
        artifactByteSize: bundle.artifact.byteSize,
        analyses: bundleToResponse(bundle).analyses,
        measurementGroup: bundle.measurementGroup ?? null,
      });
    } catch (error) {
      const serialized = serializeError(error);
      if ([429, 503, 507].includes(serialized.status)) res.setHeader('Retry-After', '30');
      res.status(serialized.status).json(serialized.body);
    }
  });

  return router;
}

function normalizeBundle(rawRun: any, role: ArtifactRoleValue): RunArtifactBundle {
  const artifact = (rawRun.artifacts as any[]).find((item) => item.role === role);
  if (!artifact) {
    throw new Error(`Benchmark run ${rawRun.id} is missing artifact role ${role}`);
  }
  return {
    run: {
      id: rawRun.id,
      benchmarkProtocolId: rawRun.benchmarkProtocolId,
      testClipId: rawRun.testClipId,
      workloadId: rawRun.workloadId,
      recipeId: rawRun.recipeId,
      environmentId: rawRun.environmentId,
      payloadHash: rawRun.payloadHash,
      inputHash: rawRun.inputHash,
      physicalSourceId: rawRun.physicalSourceId ?? null,
      encodeTimerBoundary: rawRun.encodeTimerBoundary ?? null,
      campaignId: rawRun.campaignId,
      repetitionGroupId: rawRun.repetitionGroupId,
      repetitionIndex: rawRun.repetitionIndex,
      encodeWallTimeMs: rawRun.encodeWallTimeMs,
      encodeFps: rawRun.encodeFps,
      sourceFps: rawRun.sourceFps,
      realTimeRatio: rawRun.realTimeRatio,
      sourceFrameCount: rawRun.sourceFrameCount,
      encodedFrameCount: rawRun.encodedFrameCount,
      telemetry: rawRun.telemetry,
      telemetrySources: rawRun.telemetrySources,
      telemetryMissing: rawRun.telemetryMissing,
      energyDomains: rawRun.energyDomains,
      decodeBenchmark: rawRun.decodeBenchmark,
      preRunEnvironmentCheck: rawRun.preRunEnvironmentCheck,
      ffmpegProgressTelemetry: rawRun.ffmpegProgressTelemetry,
      clientQualityDebug: rawRun.clientQualityDebug,
      status: rawRun.status,
      statusReason: rawRun.statusReason,
      benchmarkProtocol: {
        id: rawRun.benchmarkProtocol.id,
        protocolVersion: rawRun.benchmarkProtocol.protocolVersion,
        sourceSuiteVersion: rawRun.benchmarkProtocol.sourceSuiteVersion,
        minimumClientVersion: rawRun.benchmarkProtocol.minimumClientVersion,
        metricWorkerVersion: rawRun.benchmarkProtocol.metricWorkerVersion,
        canonicalRecipeRules: rawRun.benchmarkProtocol.canonicalRecipeRules,
        canonicalOutputRules: rawRun.benchmarkProtocol.canonicalOutputRules,
        state: rawRun.benchmarkProtocol.state,
      },
      testClip: {
        id: rawRun.testClip.id,
        workloadId: rawRun.testClip.workloadId,
        displayName: rawRun.testClip.displayName,
        sourceProvenance: rawRun.testClip.sourceProvenance,
        sha256: rawRun.testClip.sha256,
        byteSize: rawRun.testClip.byteSize,
        exactFrameCount: rawRun.testClip.exactFrameCount,
        exactDurationSeconds: rawRun.testClip.exactDurationSeconds,
        frameRateNumerator: rawRun.testClip.frameRateNumerator,
        frameRateDenominator: rawRun.testClip.frameRateDenominator,
        width: rawRun.testClip.width,
        height: rawRun.testClip.height,
        pixelFormat: rawRun.testClip.pixelFormat,
        bitDepth: rawRun.testClip.bitDepth,
        chromaSubsampling: rawRun.testClip.chromaSubsampling,
        colorPrimaries: rawRun.testClip.colorPrimaries,
        transferCharacteristics: rawRun.testClip.transferCharacteristics,
        matrixCoefficients: rawRun.testClip.matrixCoefficients,
        colorRange: rawRun.testClip.colorRange,
      },
      recipe: {
        id: rawRun.recipe.id,
        fingerprint: rawRun.recipe.fingerprint,
        canonicalJson: rawRun.recipe.canonicalJson,
        codecFamily: rawRun.recipe.codecFamily,
        encoderImplementation: rawRun.recipe.encoderImplementation,
        pixelFormat: rawRun.recipe.pixelFormat,
        bitDepth: rawRun.recipe.bitDepth,
        chromaSubsampling: rawRun.recipe.chromaSubsampling,
        containerFormat: rawRun.recipe.containerFormat,
        videoCodecTag: rawRun.recipe.videoCodecTag,
        profile: rawRun.recipe.profile,
        level: rawRun.recipe.level,
        gopSize: rawRun.recipe.gopSize,
        keyframeInterval: rawRun.recipe.keyframeInterval,
        requestedGopFrames: requestedGopFramesFrom(rawRun.recipe.requestedOutputSettings),
        bFrames: rawRun.recipe.bFrames,
        frameReordering: rawRun.recipe.frameReordering,
      },
      environment: {
        id: rawRun.environment.id,
        fingerprint: rawRun.environment.fingerprint,
        canonicalJson: rawRun.environment.canonicalJson,
        clientVersion: rawRun.environment.clientVersion,
        ffmpegVersion: rawRun.environment.ffmpegVersion,
      },
    },
    artifact: {
      id: artifact.id,
      benchmarkRunId: artifact.benchmarkRunId,
      role: artifact.role,
      sha256: artifact.sha256,
      byteSize: artifact.byteSize,
      storageState: artifact.storageState,
      storageProvider: artifact.storageProvider,
      storageBucket: artifact.storageBucket,
      storageKey: artifact.storageKey,
      storageUrl: artifact.storageUrl,
      mediaContainer: artifact.mediaContainer,
      stateReason: artifact.stateReason,
      stateDetails: artifact.stateDetails,
      uploadedAt: artifact.uploadedAt,
      verifiedAt: artifact.verifiedAt,
      retainedAt: artifact.retainedAt,
      deletedAt: artifact.deletedAt,
    },
    qualityAnalyses: (rawRun.qualityAnalyses as any[]).map((analysis) => ({
      id: analysis.id,
      benchmarkRunId: analysis.benchmarkRunId,
      artifactId: analysis.artifactId,
      status: analysis.status,
      metricModelId: analysis.metricModelId,
      qualityContextId: analysis.qualityContextId,
      analysisWorkerVersion: analysis.analysisWorkerVersion,
      analysisProvenance: analysis.analysisProvenance,
      vmafMean: analysis.vmafMean,
      vmafMedian: analysis.vmafMedian,
      vmafP1: analysis.vmafP1,
      vmafP5: analysis.vmafP5,
      vmafMin: analysis.vmafMin,
      vmafMax: analysis.vmafMax,
      vmafStdDev: analysis.vmafStdDev,
      vmafHarmonicMean: analysis.vmafHarmonicMean,
      worstFrameIndex: analysis.worstFrameIndex,
      worstFrameTimestampMs: analysis.worstFrameTimestampMs,
      belowThresholdFractions: analysis.belowThresholdFractions,
      vmafDistribution: analysis.vmafDistribution,
      xpsnr: analysis.xpsnr,
      ssim: analysis.ssim,
      psnr: analysis.psnr,
      videoBitrateBps: analysis.videoBitrateBps,
      videoPayloadBytes: analysis.videoPayloadBytes,
      videoPacketCount: analysis.videoPacketCount,
      measuredDurationSeconds: analysis.measuredDurationSeconds,
      bitrateMethod: analysis.bitrateMethod,
      containerBitrateBps: analysis.containerBitrateBps,
      fileSizeBytes: analysis.fileSizeBytes,
      attemptCount: analysis.attemptCount ?? 0,
      maxAttempts: analysis.maxAttempts ?? 3,
      nextRetryAt: analysis.nextRetryAt ?? null,
      leaseToken: analysis.leaseToken ?? null,
      leaseExpiresAt: analysis.leaseExpiresAt ?? null,
      startedAt: analysis.startedAt ?? null,
      completedAt: analysis.completedAt ?? null,
      lastError: analysis.lastError ?? null,
      lastErrorAt: analysis.lastErrorAt ?? null,
      createdAt: analysis.createdAt,
      updatedAt: analysis.updatedAt,
    })),
  };
}

const PRISMA_RUN_INCLUDE = {
  benchmarkProtocol: true,
  testClip: true,
  recipe: true,
  environment: true,
  artifacts: true,
  qualityAnalyses: true,
} as const;

function normalizeStoredQualityAnalysisRow(analysis: any): StoredQualityAnalysis {
  return {
    id: analysis.id,
    benchmarkRunId: analysis.benchmarkRunId,
    artifactId: analysis.artifactId,
    status: analysis.status as QualityAnalysisStatusValue,
    metricModelId: analysis.metricModelId,
    qualityContextId: analysis.qualityContextId,
    analysisWorkerVersion: analysis.analysisWorkerVersion,
    analysisProvenance: analysis.analysisProvenance,
    vmafMean: analysis.vmafMean,
    vmafMedian: analysis.vmafMedian,
    vmafP1: analysis.vmafP1,
    vmafP5: analysis.vmafP5,
    vmafMin: analysis.vmafMin,
    vmafMax: analysis.vmafMax,
    vmafStdDev: analysis.vmafStdDev,
    vmafHarmonicMean: analysis.vmafHarmonicMean,
    worstFrameIndex: analysis.worstFrameIndex,
    worstFrameTimestampMs: analysis.worstFrameTimestampMs,
    belowThresholdFractions: analysis.belowThresholdFractions,
    vmafDistribution: analysis.vmafDistribution,
    xpsnr: analysis.xpsnr,
    ssim: analysis.ssim,
    psnr: analysis.psnr,
    videoBitrateBps: analysis.videoBitrateBps,
    videoPayloadBytes: analysis.videoPayloadBytes,
    videoPacketCount: analysis.videoPacketCount,
    measuredDurationSeconds: analysis.measuredDurationSeconds,
    bitrateMethod: analysis.bitrateMethod,
    containerBitrateBps: analysis.containerBitrateBps,
    fileSizeBytes: analysis.fileSizeBytes,
    attemptCount: analysis.attemptCount ?? 0,
    maxAttempts: analysis.maxAttempts ?? 3,
    nextRetryAt: analysis.nextRetryAt ?? null,
    leaseToken: analysis.leaseToken ?? null,
    leaseExpiresAt: analysis.leaseExpiresAt ?? null,
    startedAt: analysis.startedAt ?? null,
    completedAt: analysis.completedAt ?? null,
    lastError: analysis.lastError ?? null,
    lastErrorAt: analysis.lastErrorAt ?? null,
    createdAt: analysis.createdAt,
    updatedAt: analysis.updatedAt,
  };
}

const CAPACITY_LOCK = 714552;
async function lockCapacity(tx: any): Promise<void> { await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock($1)', CAPACITY_LOCK); }
async function databaseNow(tx: any): Promise<Date> {
  const rows = await tx.$queryRawUnsafe('SELECT (clock_timestamp() AT TIME ZONE \'UTC\') AS now');
  return rows[0].now;
}
async function lockOwnedAnalysis(tx: any, analysisId: string, token: string | null | undefined): Promise<any[]> {
  // A predicate on the locking SELECT itself can be evaluated before waiting.
  await tx.$queryRawUnsafe('SELECT id FROM "QualityAnalysis" WHERE id = $1 FOR UPDATE', analysisId);
  const owned = await tx.$queryRawUnsafe('SELECT id, "analysisProvenance" FROM "QualityAnalysis" WHERE id = $1 AND status = \'PENDING\' AND "leaseToken" = $2 AND "leaseExpiresAt" > (clock_timestamp() AT TIME ZONE \'UTC\')', analysisId, token ?? '');
  if (owned.length !== 1) throw new Error('Analysis lease ownership expired or superseded');
  return owned;
}
async function assertAdmission(tx: any, bytes: number, budget: AdmissionBudget, excludeId?: string): Promise<void> {
  const now = await databaseNow(tx);
  const reserved = { storageState: 'PENDING', OR: [{ reservationExpiresAt: { gt: now } }, { uploadLeaseExpiresAt: { gt: now } }], ...(excludeId ? { id: { not: excludeId } } : {}) };
  const pending = await tx.artifact.count({ where: reserved });
  const analyses = await tx.qualityAnalysis.count({ where: { status: 'PENDING' } });
  const unqueued = await tx.artifact.count({ where: { storageState: 'UPLOADED', qualityAnalyses: { none: {} } } });
  if (pending >= budget.maxPendingArtifacts || pending + analyses + unqueued >= budget.maxPendingAnalyses) throw new HttpError(503, 'Contribution backlog capacity reserved; retry later');
  const reservedBytes = (await tx.artifact.aggregate({ where: reserved, _sum: { byteSize: true } }))._sum.byteSize ?? 0;
  const publishedBytes = (await tx.artifact.aggregate({ where: { storageState: { in: ['UPLOADED', 'VERIFIED', 'RETAINED', 'REJECTED'] } }, _sum: { byteSize: true } }))._sum.byteSize ?? 0;
  if (budget.storageQuotaBytes != null && publishedBytes + reservedBytes + bytes > budget.storageQuotaBytes) throw new HttpError(507, 'Artifact storage quota reserved');
  if (budget.availableBytes == null || budget.availableBytes - reservedBytes - bytes < budget.storageReserveBytes) throw new HttpError(507, 'Artifact filesystem reserve unavailable');
}
function immutableRunHash(input: CreateRunInput): string {
  const { admission: _admission, payloadHash: _key, ...immutable } = input;
  return sha256Hex(Buffer.from(canonicalJsonString(JSON.parse(JSON.stringify(immutable)) as JsonValue)));
}

function mergeRetainedStateDetails(prior: unknown, next: unknown): Record<string, unknown> {
  const base = prior !== null && typeof prior === 'object' && !Array.isArray(prior) ? prior as Record<string, unknown> : {};
  const update = next !== null && typeof next === 'object' && !Array.isArray(next) ? next as Record<string, unknown> : {};
  return { ...base, ...update };
}

export function createPrismaArtifactPipelinePersistence(client: PrismaClient, config = mergeArtifactPipelineConfig(undefined)): ArtifactPipelinePersistence {
  return {
    async withRunCreationTransaction(work) {
      return client.$transaction(async tx => {
        // Intake metadata is public input too: rollback its bootstraps when a
        // later identity, timing, group or capacity check rejects the run.
        // Acquire the existing capacity lock before identity upserts to preserve
        // a consistent lock order with the final admission transaction.
        await lockCapacity(tx);
        const scopedClient = new Proxy(tx, {
          get(target, key) {
            // Reuse persistence helpers inside this already-owned transaction;
            // Prisma transaction clients do not support nested transactions.
            if (key === '$transaction') return async (callback: (scope: typeof tx) => Promise<unknown>) => callback(target);
            return Reflect.get(target, key);
          },
        }) as unknown as PrismaClient;
        return work(createPrismaArtifactPipelinePersistence(scopedClient, config));
      }, { timeout: 30_000, maxWait: 30_000 });
    },
    async getCompatibilityProtocols() {
      return client.benchmarkProtocol.findMany({ where: { OR: [{ state: 'ACTIVE' }, {
        protocolVersion: SERVER_CANONICAL_PROTOCOL_VERSION, sourceSuiteVersion: SUITE_V1_VERSION,
        metricWorkerVersion: DEFAULT_ANALYZER_VERSION,
      }] }, orderBy: { id: 'asc' }, take: 3 });
    },
    async resolveOrBootstrapBenchmarkProtocol(input) {
      const activeProtocol = await client.benchmarkProtocol.findFirst({
        where: { state: 'ACTIVE' },
        orderBy: { activatedAt: 'desc' },
      });
      if (activeProtocol && (
        activeProtocol.protocolVersion !== input.protocolVersion
        || activeProtocol.sourceSuiteVersion !== input.sourceSuiteVersion
        || activeProtocol.metricWorkerVersion !== input.metricWorkerVersion
      )) {
        throw new HttpError(
          409,
          `Server canonical protocol is ${activeProtocol.protocolVersion}/${activeProtocol.sourceSuiteVersion}/${activeProtocol.metricWorkerVersion}; client declared ${input.protocolVersion}/${input.sourceSuiteVersion}/${input.metricWorkerVersion}`,
        );
      }
      const existing = await client.benchmarkProtocol.findUnique({
        where: {
          protocolVersion_sourceSuiteVersion_metricWorkerVersion: {
            protocolVersion: input.protocolVersion,
            sourceSuiteVersion: input.sourceSuiteVersion,
            metricWorkerVersion: input.metricWorkerVersion,
          },
        },
      });
      const canonicalRecipeRules = toCanonicalJsonString(input.canonicalRecipeRules, 'benchmarkProtocol.canonicalRecipeRules');
      const canonicalOutputRules = toCanonicalJsonString(input.canonicalOutputRules, 'benchmarkProtocol.canonicalOutputRules');
      if (existing) {
        if (existing.minimumClientVersion !== input.minimumClientVersion) {
          throw new HttpError(409, `Benchmark protocol ${input.protocolVersion} minimum client version does not match stored canonical value`);
        }
        if (canonicalJsonString(existing.canonicalRecipeRules as JsonValue) !== canonicalRecipeRules) {
          throw new HttpError(409, `Benchmark protocol ${input.protocolVersion} canonicalRecipeRules do not match stored canonical value`);
        }
        if (canonicalJsonString(existing.canonicalOutputRules as JsonValue) !== canonicalOutputRules) {
          throw new HttpError(409, `Benchmark protocol ${input.protocolVersion} canonicalOutputRules do not match stored canonical value`);
        }
        // Score contexts are activated separately after review.
        return {
          id: existing.id,
          protocolVersion: existing.protocolVersion,
          sourceSuiteVersion: existing.sourceSuiteVersion,
          minimumClientVersion: existing.minimumClientVersion,
          metricWorkerVersion: existing.metricWorkerVersion,
          canonicalRecipeRules: existing.canonicalRecipeRules,
          canonicalOutputRules: existing.canonicalOutputRules,
          state: existing.state,
        };
      }
      const created = await client.benchmarkProtocol.upsert({
        where: { protocolVersion_sourceSuiteVersion_metricWorkerVersion: { protocolVersion: input.protocolVersion, sourceSuiteVersion: input.sourceSuiteVersion, metricWorkerVersion: input.metricWorkerVersion } },
        update: {},
        create: {
          protocolVersion: input.protocolVersion,
          sourceSuiteVersion: input.sourceSuiteVersion,
          minimumClientVersion: input.minimumClientVersion,
          canonicalRecipeRules: input.canonicalRecipeRules as any,
          canonicalOutputRules: input.canonicalOutputRules as any,
          metricWorkerVersion: input.metricWorkerVersion,
          state: 'ACTIVE',
          activatedAt: new Date(),
        } as any,
      }).catch(async error => {
        if (error?.code !== 'P2002') throw error;
        return await client.benchmarkProtocol.findUniqueOrThrow({ where: { protocolVersion_sourceSuiteVersion_metricWorkerVersion: { protocolVersion: input.protocolVersion, sourceSuiteVersion: input.sourceSuiteVersion, metricWorkerVersion: input.metricWorkerVersion } } });
      });
      // Corrected protocols never inherit historical calibrated contexts.
      return {
        id: created.id,
        protocolVersion: created.protocolVersion,
        sourceSuiteVersion: created.sourceSuiteVersion,
        minimumClientVersion: created.minimumClientVersion,
        metricWorkerVersion: created.metricWorkerVersion,
        canonicalRecipeRules: created.canonicalRecipeRules,
        canonicalOutputRules: created.canonicalOutputRules,
        state: created.state,
      };
    },
    async upsertCanonicalTestClip(input) {
      const existing = await client.testClip.findUnique({
        where: {
          suiteId_suiteVersion_clipKey: {
            suiteId: input.suiteId,
            suiteVersion: input.suiteVersion,
            clipKey: input.clipKey,
          },
        },
      });
      if (existing) {
        const canonicalExisting = canonicalJsonString({
          suiteId: existing.suiteId,
          suiteVersion: existing.suiteVersion,
          manifestVersion: existing.manifestVersion,
          clipKey: existing.clipKey,
          displayName: existing.displayName,
          workloadId: existing.workloadId,
          contentClass: existing.contentClass,
          sourceProvenance: existing.sourceProvenance as JsonValue,
          sha256: existing.sha256,
          byteSize: existing.byteSize,
          exactFrameCount: existing.exactFrameCount,
          exactDurationSeconds: existing.exactDurationSeconds,
          frameRateNumerator: existing.frameRateNumerator,
          frameRateDenominator: existing.frameRateDenominator,
          width: existing.width,
          height: existing.height,
          pixelFormat: existing.pixelFormat,
          bitDepth: existing.bitDepth,
          chromaSubsampling: existing.chromaSubsampling,
          colorPrimaries: existing.colorPrimaries,
          transferCharacteristics: existing.transferCharacteristics,
          matrixCoefficients: existing.matrixCoefficients,
          colorRange: existing.colorRange,
          scanType: existing.scanType,
          hdrMetadata: existing.hdrMetadata as JsonValue | null,
        } as JsonValue);
        const canonicalIncoming = canonicalJsonString(input as unknown as JsonValue);
        if (canonicalExisting !== canonicalIncoming) {
          throw new HttpError(409, `Canonical TestClip ${input.clipKey} already exists with immutable fields that differ from the current suite manifest`);
        }
        return {
          id: existing.id,
          workloadId: existing.workloadId,
          displayName: existing.displayName,
          sourceProvenance: existing.sourceProvenance,
          sha256: existing.sha256,
          byteSize: existing.byteSize,
          exactFrameCount: existing.exactFrameCount,
          exactDurationSeconds: existing.exactDurationSeconds,
          frameRateNumerator: existing.frameRateNumerator,
          frameRateDenominator: existing.frameRateDenominator,
          width: existing.width,
          height: existing.height,
          pixelFormat: existing.pixelFormat,
          bitDepth: existing.bitDepth,
          chromaSubsampling: existing.chromaSubsampling,
          colorPrimaries: existing.colorPrimaries,
          transferCharacteristics: existing.transferCharacteristics,
          matrixCoefficients: existing.matrixCoefficients,
          colorRange: existing.colorRange,
        };
      }
      const clip = await client.testClip.upsert({
        where: { suiteId_suiteVersion_clipKey: { suiteId: input.suiteId, suiteVersion: input.suiteVersion, clipKey: input.clipKey } }, update: {},
        create: input as any,
      }).catch(async error => {
        if (error?.code !== 'P2002') throw error;
        return await client.testClip.findUniqueOrThrow({ where: { suiteId_suiteVersion_clipKey: { suiteId: input.suiteId, suiteVersion: input.suiteVersion, clipKey: input.clipKey } } });
      });
      return {
        id: clip.id,
        workloadId: clip.workloadId,
        displayName: clip.displayName,
        sourceProvenance: clip.sourceProvenance,
        sha256: clip.sha256,
        byteSize: clip.byteSize,
        exactFrameCount: clip.exactFrameCount,
        exactDurationSeconds: clip.exactDurationSeconds,
        frameRateNumerator: clip.frameRateNumerator,
        frameRateDenominator: clip.frameRateDenominator,
        width: clip.width,
        height: clip.height,
        pixelFormat: clip.pixelFormat,
        bitDepth: clip.bitDepth,
        chromaSubsampling: clip.chromaSubsampling,
        colorPrimaries: clip.colorPrimaries,
        transferCharacteristics: clip.transferCharacteristics,
        matrixCoefficients: clip.matrixCoefficients,
        colorRange: clip.colorRange,
      };
    },
    async resolveOrBootstrapRecipe(input) {
      const identity = asRecipeIdentityInput(input.identity);
      let fingerprintResult;
      try {
        fingerprintResult = buildRecipeFingerprint(identity);
      } catch (error) {
        throw new HttpError(400, `Invalid canonical recipe identity: ${normalizeError(error)}`);
      }
      if (fingerprintResult.fingerprint !== input.fingerprint) {
        throw new HttpError(409, 'Recipe fingerprint does not match canonical normalized identity');
      }
      assertCanonicalJsonMatch(fingerprintResult.canonicalJson, input.canonicalJson, 'recipe.canonicalJson');

      const existing = await client.recipe.findUnique({
        where: { fingerprint: input.fingerprint },
      });
      if (existing) {
        if (canonicalJsonString(existing.canonicalJson as JsonValue) !== fingerprintResult.canonicalJson) {
          throw new HttpError(409, `Recipe fingerprint ${input.fingerprint} already exists with different canonical JSON`);
        }
        return {
          id: existing.id,
          fingerprint: existing.fingerprint,
          canonicalJson: existing.canonicalJson,
          codecFamily: existing.codecFamily,
          encoderImplementation: existing.encoderImplementation,
          pixelFormat: existing.pixelFormat,
          bitDepth: existing.bitDepth,
          chromaSubsampling: existing.chromaSubsampling,
          containerFormat: existing.containerFormat,
          videoCodecTag: existing.videoCodecTag,
          profile: existing.profile,
          level: existing.level,
          gopSize: existing.gopSize,
          keyframeInterval: existing.keyframeInterval,
          bFrames: existing.bFrames,
          frameReordering: existing.frameReordering,
        };
      }

      const normalized = fingerprintResult.normalized;
      const created = await client.recipe.upsert({
        where: { fingerprint: input.fingerprint }, update: {},
        create: {
          fingerprint: fingerprintResult.fingerprint,
          canonicalJson: JSON.parse(fingerprintResult.canonicalJson),
          codecFamily: normalized.codecFamily,
          encoderImplementation: normalized.encoderImplementation,
          encoderVersion: normalized.encoderVersion,
          preset: normalized.preset,
          tune: normalized.tune,
          profile: normalized.profile,
          level: normalized.level,
          tier: normalized.tier,
          pixelFormat: normalized.pixelFormat,
          bitDepth: normalized.bitDepth,
          chromaSubsampling: normalized.chromaSubsampling,
          containerFormat: normalized.containerFormat,
          videoCodecTag: normalized.videoCodecTag,
          requestedRateControlMode: toPrismaRateControlMode(normalized.requestedRateControl.mode) as any,
          requestedQualityValue: normalized.requestedRateControl.qualityValue,
          requestedTargetBitrateKbps: normalized.requestedRateControl.targetBitrateKbps,
          requestedMaxBitrateKbps: normalized.requestedRateControl.maxBitrateKbps,
          requestedBufferSizeKbits: normalized.requestedRateControl.bufferSizeKbits,
          requestedQmin: normalized.requestedRateControl.qmin,
          requestedQmax: normalized.requestedRateControl.qmax,
          effectiveRateControlMode: toPrismaRateControlMode(normalized.effectiveRateControl.mode) as any,
          effectiveQualityValue: normalized.effectiveRateControl.qualityValue,
          effectiveTargetBitrateKbps: normalized.effectiveRateControl.targetBitrateKbps,
          effectiveMaxBitrateKbps: normalized.effectiveRateControl.maxBitrateKbps,
          effectiveBufferSizeKbits: normalized.effectiveRateControl.bufferSizeKbits,
          effectiveQmin: normalized.effectiveRateControl.qmin,
          effectiveQmax: normalized.effectiveRateControl.qmax,
          requestedRateControl: normalized.requestedRateControl as any,
          effectiveRateControl: normalized.effectiveRateControl as any,
          requestedOutputSettings: normalized.requestedOutputSettings as any,
          effectiveOutputSettings: normalized.effectiveOutputSettings as any,
          normalizedRequestedOptions: normalized.normalizedRequestedOptions as any,
          normalizedEffectiveOptions: normalized.normalizedEffectiveOptions as any,
          gopSize: normalized.gopSize,
          keyframeInterval: normalized.keyframeInterval,
          bFrames: normalized.bFrames,
          frameReordering: normalized.frameReordering,
          lookahead: normalized.lookahead,
          filmGrainSynthesis: normalized.filmGrainSynthesis as any,
          majorTools: normalized.majorTools as any,
        } as any,
      }).catch(async error => {
        if (error?.code !== 'P2002') throw error;
        return await client.recipe.findUniqueOrThrow({ where: { fingerprint: input.fingerprint } });
      });
      return {
        id: created.id,
        fingerprint: created.fingerprint,
        canonicalJson: created.canonicalJson,
        codecFamily: created.codecFamily,
        encoderImplementation: created.encoderImplementation,
        pixelFormat: created.pixelFormat,
        bitDepth: created.bitDepth,
        chromaSubsampling: created.chromaSubsampling,
        containerFormat: created.containerFormat,
        videoCodecTag: created.videoCodecTag,
        profile: created.profile,
        level: created.level,
        gopSize: created.gopSize,
        keyframeInterval: created.keyframeInterval,
        bFrames: created.bFrames,
        frameReordering: created.frameReordering,
      };
    },
    async resolveOrBootstrapEnvironment(input) {
      const identity = asEnvironmentIdentityInput(input.identity);
      let fingerprintResult;
      try {
        fingerprintResult = buildEnvironmentFingerprint(identity);
      } catch (error) {
        throw new HttpError(400, `Invalid canonical environment identity: ${normalizeError(error)}`);
      }
      if (fingerprintResult.fingerprint !== input.fingerprint) {
        throw new HttpError(409, 'Environment fingerprint does not match canonical normalized identity');
      }
      assertCanonicalJsonMatch(fingerprintResult.canonicalJson, input.canonicalJson, 'environment.canonicalJson');
      const existing = await client.environment.findUnique({
        where: { fingerprint: input.fingerprint },
      });
      if (existing) {
        if (canonicalJsonString(existing.canonicalJson as JsonValue) !== fingerprintResult.canonicalJson) {
          throw new HttpError(409, `Environment fingerprint ${input.fingerprint} already exists with different canonical JSON`);
        }
        return {
          id: existing.id,
          fingerprint: existing.fingerprint,
          canonicalJson: existing.canonicalJson,
          clientVersion: existing.clientVersion,
          ffmpegVersion: existing.ffmpegVersion,
        };
      }
      const normalized = fingerprintResult.normalized;
      const created = await client.environment.upsert({
        where: { fingerprint: input.fingerprint }, update: {},
        create: {
          fingerprint: fingerprintResult.fingerprint,
          canonicalJson: JSON.parse(fingerprintResult.canonicalJson),
          cpuModel: normalized.cpuModel,
          cpuArchitecture: normalized.cpuArchitecture,
          physicalCoreCount: normalized.physicalCoreCount,
          logicalThreadCount: normalized.logicalThreadCount,
          physicalMemoryBytes: normalized.physicalMemoryBytes == null ? null : BigInt(normalized.physicalMemoryBytes),
          gpuModel: normalized.gpuModel,
          selectedAcceleratorId: normalized.selectedAcceleratorId,
          selectedAccelerator: normalized.selectedAccelerator,
          driverVersion: normalized.driverVersion,
          osName: normalized.osName,
          osVersion: normalized.osVersion,
          ffmpegBuildFingerprint: normalized.ffmpegBuildFingerprint,
          ffmpegVersion: normalized.ffmpegVersion,
          encoderVersion: normalized.encoderVersion,
          clientVersion: normalized.clientVersion,
          executionArchitecture: normalized.executionArchitecture,
          translationMode: normalized.translationMode,
          runtimeIdentity: normalized.runtimeIdentity as any,
          selectedDeviceEvidence: normalized.selectedDeviceEvidence as any,
        } as any,
      }).catch(async error => {
        if (error?.code !== 'P2002') throw error;
        return await client.environment.findUniqueOrThrow({ where: { fingerprint: input.fingerprint } });
      });
      return {
        id: created.id,
        fingerprint: created.fingerprint,
        canonicalJson: created.canonicalJson,
        clientVersion: created.clientVersion,
        ffmpegVersion: created.ffmpegVersion,
      };
    },
    async reserveUpload(artifactId, budget) {
      await client.$transaction(async tx => {
        await lockCapacity(tx);
        const artifact = await tx.artifact.findUniqueOrThrow({ where: { id: artifactId } });
        if (artifact.storageState !== 'PENDING') return;
        if ((artifact as any).reservationExpiresAt > await databaseNow(tx)) return;
        await assertAdmission(tx, artifact.byteSize ?? 0, budget, artifactId);
        await tx.artifact.update({ where: { id: artifactId }, data: { reservationExpiresAt: new Date(Date.now() + budget.reservationMs) } as any });
      }, { timeout: 30_000, maxWait: 30_000 });
    },
    async claimUploadSlot(artifactId, token, deadline, maximum) {
      const durationMs = Math.max(1, deadline.getTime() - Date.now());
      return await client.$transaction(async tx => {
        await lockCapacity(tx);
        await tx.$queryRawUnsafe('SELECT id FROM "Artifact" WHERE id = $1 FOR UPDATE', artifactId);
        const now = await databaseNow(tx);
        const active = await tx.artifact.count({ where: { uploadLeaseExpiresAt: { gt: now } } as any });
        if (active >= maximum) return null;
        const changed = await tx.artifact.updateMany({ where: { id: artifactId, OR: [{ uploadLeaseExpiresAt: null }, { uploadLeaseExpiresAt: { lte: now } }] } as any,
          data: { uploadLeaseToken: token, uploadLeaseExpiresAt: new Date(now.getTime() + durationMs) } as any });
        return changed.count === 1 ? new Date(now.getTime() + durationMs) : null;
      }, { timeout: 30_000, maxWait: 30_000 });
    },
    async releaseUploadSlot(artifactId, token) {
      await client.artifact.updateMany({ where: { id: artifactId, uploadLeaseToken: token } as any, data: { uploadLeaseToken: null, uploadLeaseExpiresAt: null } as any });
    },
    async createOrFetchRun(input) {
      const result = await client.$transaction(async (tx) => {
        await lockCapacity(tx);
        const contentHash = immutableRunHash(input);
        const existing = await tx.benchmarkRun.findUnique({
          where: { payloadHash: input.payloadHash },
          include: PRISMA_RUN_INCLUDE,
        });
        if (existing) {
          if ((existing as any).immutablePayloadHash !== contentHash) throw new HttpError(409, 'Idempotency key conflicts with immutable run contents');
          return { run: existing, created: false };
        }
        let sealedReceipt: MeasurementGroupReceipt | null = null;
        if (input.physicalSourceId && input.campaignId && input.repetitionGroupId) {
          const siblings = await tx.benchmarkRun.findMany({ where: { physicalSourceId: input.physicalSourceId, campaignId: input.campaignId, repetitionGroupId: input.repetitionGroupId }, take: 5 });
          const receipt = parseMeasurementGroupReceipt(receiptFromRun(input), input);
          for (const sibling of siblings) {
            if (sibling.repetitionIndex === input.repetitionIndex) throw new HttpError(409, 'A measurement group repetition already has an immutable run');
            if (['benchmarkProtocolId', 'testClipId', 'workloadId', 'recipeId', 'environmentId'].some(key => (sibling as any)[key] !== (input as any)[key])) throw new HttpError(409, 'Measurement group identity cannot span different experiment contexts');
            const prior = parseMeasurementGroupReceipt(receiptFromRun(sibling));
            if (prior && !receipt) {
              // Observed live: a group member measured before the campaign was interrupted
              // submits receipt-less, while a sealing replay already stored the completed
              // receipt on a sibling. Rejecting that member forever strands the group with a
              // receipt demanding a member it will never accept. The stored sealed receipt is
              // the group's immutable proof; it admits this exact attempt only when it counted
              // the very repetition and elapsed time being submitted within one identical
              // experiment context, and the canonical sealed receipt is then materialized on
              // the admitted row so later siblings still see homogeneous group evidence.
              const inputWall = input.encodeWallTimeMs;
              const counted = inputWall != null && prior.countedAttempts.some(attempt => attempt.repetitionIndex === input.repetitionIndex && receiptWallTimesEqual(attempt.encodeWallTimeMs, inputWall));
              if (!counted) throw new HttpError(409, 'Measurement group members must all carry the completed group receipt');
              if (sealedReceipt && !receiptsEquivalent(sealedReceipt, prior)) throw new HttpError(409, 'Measurement group sealed receipts disagree across siblings');
              sealedReceipt = prior;
            } else if (!prior && receipt) {
              throw new HttpError(409, 'Measurement group members must all carry the completed group receipt');
            } else if (prior && receipt) {
              const inputWall = input.encodeWallTimeMs;
              const counted = inputWall != null && prior.countedAttempts.some(attempt => attempt.repetitionIndex === input.repetitionIndex && receiptWallTimesEqual(attempt.encodeWallTimeMs, inputWall));
              if (!counted || !receiptsEquivalent(prior, receipt)) throw new HttpError(409, 'Measurement group completed receipt is immutable');
              if (sealedReceipt && !receiptsEquivalent(sealedReceipt, prior)) throw new HttpError(409, 'Measurement group sealed receipts disagree across siblings');
              sealedReceipt = prior;
            }
          }
        }
        // All writers take lockCapacity before reading. A new client key
        // must not count the exact same immutable measurement twice.
        const duplicate = await tx.benchmarkRun.findFirst({
          where: { immutablePayloadHash: contentHash },
          select: { id: true },
        });
        if (duplicate) throw new HttpError(409, 'Measurement already registered under another idempotency key');
        if (input.admission) await assertAdmission(tx, input.artifact.byteSize, input.admission);
        const createdAt = await databaseNow(tx);
        const created = await tx.benchmarkRun.create({
          data: {
            createdAt,
            benchmarkProtocolId: input.benchmarkProtocolId,
            testClipId: input.testClipId,
            workloadId: input.workloadId,
            recipeId: input.recipeId,
            environmentId: input.environmentId,
            payloadHash: input.payloadHash,
            immutablePayloadHash: contentHash,
            inputHash: input.inputHash ?? null,
            physicalSourceId: input.physicalSourceId ?? null,
            encodeTimerBoundary: input.encodeTimerBoundary ?? null,
            campaignId: input.campaignId ?? null,
            repetitionGroupId: input.repetitionGroupId ?? null,
            repetitionIndex: input.repetitionIndex ?? null,
            encodeWallTimeMs: input.encodeWallTimeMs ?? null,
            encodeFps: input.encodeFps ?? null,
            sourceFps: input.sourceFps ?? null,
            realTimeRatio: input.realTimeRatio ?? null,
            sourceFrameCount: input.sourceFrameCount ?? null,
            encodedFrameCount: input.encodedFrameCount ?? null,
            telemetry: input.telemetry as any,
            telemetrySources: input.telemetrySources as any,
            telemetryMissing: input.telemetryMissing as any,
            energyDomains: input.energyDomains as any,
            decodeBenchmark: input.decodeBenchmark as any,
            preRunEnvironmentCheck: (sealedReceipt
              ? { ...((input.preRunEnvironmentCheck as Record<string, unknown> | null) ?? {}), measurementGroup: sealedReceipt }
              : input.preRunEnvironmentCheck) as any,
            ffmpegProgressTelemetry: input.ffmpegProgressTelemetry as any,
            clientQualityDebug: input.clientQualityDebug as any,
            artifacts: {
              create: {
                createdAt,
                role: input.artifact.role,
                reservationExpiresAt: new Date(createdAt.getTime() + (input.admission?.reservationMs ?? 86_400_000)),
                sha256: input.artifact.sha256,
                byteSize: input.artifact.byteSize,
                mediaContainer: input.artifact.mediaContainer ?? null,
              },
            },
          } as any,
          include: PRISMA_RUN_INCLUDE,
        });
        return { run: created, created: true };
      }, { timeout: 30_000, maxWait: 30_000 });
      return { bundle: normalizeBundle(result.run, input.artifact.role), created: result.created };
    },
    async getRunArtifact(benchmarkRunId, role) {
      const run = await client.benchmarkRun.findUnique({
        where: { id: benchmarkRunId },
        include: PRISMA_RUN_INCLUDE,
      });
      if (!run) return null;
      const bundle = normalizeBundle(run, role);
      return { ...bundle, measurementGroup: await loadMeasurementGroupEligibility(client, run, { metricModelId: deriveMetricModelFallback(bundle) }) };
    },
    async getArtifactBySha256(sha256) {
      const artifact = await client.artifact.findFirst({
        where: { sha256 },
      });
      if (!artifact) return null;
      return {
        id: artifact.id,
        benchmarkRunId: artifact.benchmarkRunId,
        role: artifact.role as ArtifactRoleValue,
        sha256: artifact.sha256,
        byteSize: artifact.byteSize,
        storageState: artifact.storageState as ArtifactStorageStateValue,
        storageProvider: artifact.storageProvider,
        storageBucket: artifact.storageBucket,
        storageKey: artifact.storageKey,
        storageUrl: artifact.storageUrl,
        mediaContainer: artifact.mediaContainer,
        stateReason: (artifact as any).stateReason ?? null,
        stateDetails: (artifact as any).stateDetails ?? null,
        uploadedAt: (artifact as any).uploadedAt ?? null,
        verifiedAt: (artifact as any).verifiedAt ?? null,
        retainedAt: (artifact as any).retainedAt ?? null,
        deletedAt: (artifact as any).deletedAt ?? null,
      };
    },
    async markArtifactUploaded(input) {
      const run = await client.$transaction(async (tx) => {
        await tx.$queryRawUnsafe('SELECT id FROM "Artifact" WHERE id = $1 FOR UPDATE', input.artifactId);
        const bound = await tx.artifact.findUniqueOrThrow({ where: { id: input.artifactId } });
        if (input.uploadLeaseToken && ((bound as any).uploadLeaseToken !== input.uploadLeaseToken || !((bound as any).uploadLeaseExpiresAt > await databaseNow(tx)))) throw new HttpError(409, 'Upload lease ownership expired or superseded');
        if (bound.sha256 !== input.sha256 || bound.byteSize !== input.byteSize) throw new HttpError(409, 'Artifact contents conflict with immutable binding');
        if (bound.storageState !== 'PENDING') return await tx.benchmarkRun.findUniqueOrThrow({ where: { id: bound.benchmarkRunId }, include: PRISMA_RUN_INCLUDE });
        const artifact = await tx.artifact.update({
          where: { id: input.artifactId },
          data: {
            sha256: input.sha256,
            byteSize: input.byteSize,
            mediaContainer: input.mediaContainer,
            storageState: 'UPLOADED',
            reservationExpiresAt: null,
            storageProvider: input.storageProvider,
            storageBucket: input.storageBucket,
            storageKey: input.storageKey,
            storageUrl: input.storageUrl,
            stateReason: null,
            // Upload completion must not erase prior lifecycle audit (e.g. operatorRequeue);
            // completion fields win same-named keys but retention of the prior trail is required.
            stateDetails: mergeRetainedStateDetails(bound.stateDetails, input.stateDetails) as any,
            uploadedAt: new Date(),
          } as any,
        });
        return await tx.benchmarkRun.findUniqueOrThrow({
          where: { id: artifact.benchmarkRunId },
          include: PRISMA_RUN_INCLUDE,
        });
      }, { timeout: 30_000, maxWait: 30_000 });
      return normalizeBundle(run, 'ENCODED');
    },
    async markArtifactState(input) {
      const run = await client.$transaction(async (tx) => {
        await tx.$queryRawUnsafe('SELECT id FROM "Artifact" WHERE id = $1 FOR UPDATE', input.artifactId);
        const bound = await tx.artifact.findUniqueOrThrow({ where: { id: input.artifactId } });
        if (input.uploadLeaseToken && ((bound as any).uploadLeaseToken !== input.uploadLeaseToken || !((bound as any).uploadLeaseExpiresAt > await databaseNow(tx)))) throw new HttpError(409, 'Upload lease ownership expired or superseded');
        if (['PENDING', 'REJECTED'].includes(input.storageState) && bound.storageState !== 'PENDING') return await tx.benchmarkRun.findUniqueOrThrow({ where: { id: bound.benchmarkRunId }, include: PRISMA_RUN_INCLUDE });
        const artifact = await tx.artifact.update({
          where: { id: input.artifactId },
          data: {
            storageState: input.storageState,
            stateReason: input.stateReason ?? null,
            // Lifecycle transitions merge over prior stateDetails so the operator requeue audit and
            // earlier rejection evidence survive re-rejection/retry instead of being replaced.
            stateDetails: mergeRetainedStateDetails(bound.stateDetails, input.stateDetails) as any,
            verifiedAt: input.storageState === 'VERIFIED' ? new Date() : undefined,
            retainedAt: input.storageState === 'RETAINED' ? new Date() : undefined,
            deletedAt: input.storageState === 'DELETED' ? new Date() : undefined,
          } as any,
        });
        if (input.storageState === 'REJECTED') {
          await tx.benchmarkRun.update({
            where: { id: artifact.benchmarkRunId },
            data: {
              status: 'REJECTED',
              statusReason: input.stateReason ?? 'Encoded artifact rejected',
              decidedAt: new Date(),
            },
          });
        }
        return await tx.benchmarkRun.findUniqueOrThrow({
          where: { id: artifact.benchmarkRunId },
          include: PRISMA_RUN_INCLUDE,
        });
      }, { timeout: 30_000, maxWait: 30_000 });
      return normalizeBundle(run, 'ENCODED');
    },
    async requeueRejectedArtifact(input) {
      // Audited recovery for artifacts rejected by an upload-time validation defect:
      // the run keeps its immutable identity (payloadHash, sha256, byteSize); only the
      // mutable storage state returns to PENDING so a re-upload passes the full current
      // validation pipeline. The prior rejection evidence is preserved in stateDetails.
      const run = await client.$transaction(async (tx) => {
        await tx.$queryRawUnsafe('SELECT id FROM "Artifact" WHERE id = $1 FOR UPDATE', input.artifactId);
        const bound = await tx.artifact.findUniqueOrThrow({ where: { id: input.artifactId } });
        if (bound.storageState !== 'REJECTED') throw new HttpError(409, 'Only REJECTED artifacts can be requeued by an operator');
        const now = await databaseNow(tx);
        await tx.artifact.update({
          where: { id: input.artifactId },
          data: {
            storageState: 'PENDING',
            stateReason: 'OPERATOR_REQUEUED',
            stateDetails: {
              operatorRequeue: { operator: input.operator, reason: input.reason, at: now.toISOString(),
                priorStateReason: bound.stateReason ?? null, priorStateDetails: bound.stateDetails ?? null },
            } satisfies Prisma.InputJsonObject,
            reservationExpiresAt: new Date(now.getTime() + 86_400_000),
            uploadLeaseToken: null, uploadLeaseExpiresAt: null,
            storageKey: null, storageUrl: null, uploadedAt: null, verifiedAt: null, retainedAt: null,
          } satisfies Prisma.ArtifactUncheckedUpdateInput,
        });
        await tx.benchmarkRun.update({
          where: { id: bound.benchmarkRunId },
          data: { status: 'PENDING', statusReason: 'Encoded artifact requeued by operator for validated reupload', decidedAt: null },
        });
        return await tx.benchmarkRun.findUniqueOrThrow({ where: { id: bound.benchmarkRunId }, include: PRISMA_RUN_INCLUDE });
      }, { timeout: 30_000, maxWait: 30_000 });
      return normalizeBundle(run, 'ENCODED');
    },
    async getQualityAnalysis(benchmarkRunId, metricModelId, analysisWorkerVersion) {
      const analysis = await client.qualityAnalysis.findUnique({
        where: {
          benchmarkRunId_metricModelId_analysisWorkerVersion: {
            benchmarkRunId,
            metricModelId,
            analysisWorkerVersion,
          },
        },
      });
      return analysis ? normalizeStoredQualityAnalysisRow(analysis) : null;
    },
    async ensureQualityAnalysisQueued(input) {
      const run = await client.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock(714555)');
        await lockCapacity(tx);
        const now = await databaseNow(tx);
        const existing = await tx.qualityAnalysis.findUnique({
          where: {
            benchmarkRunId_metricModelId_analysisWorkerVersion: {
              benchmarkRunId: input.benchmarkRunId,
              metricModelId: input.metricModelId,
              analysisWorkerVersion: input.analysisWorkerVersion,
            },
          },
        });
        if (existing) {
          // A retry is a read of the same immutable identity, never a lease reset or poison-job reset.
          return await tx.benchmarkRun.findUniqueOrThrow({ where: { id: input.benchmarkRunId }, include: PRISMA_RUN_INCLUDE });
        } else {
          if (await tx.qualityAnalysis.count({ where: { status: 'PENDING' } }) >= (input.maxPendingAnalyses ?? config.maxPendingAnalyses)) throw new HttpError(503, 'Authoritative analysis backlog limit exceeded');
          await tx.qualityAnalysis.create({
            data: {
              createdAt: now,
              benchmarkRunId: input.benchmarkRunId,
              artifactId: input.artifactId,
              status: 'PENDING',
              metricModelId: input.metricModelId,
              analysisWorkerVersion: input.analysisWorkerVersion,
              analysisProvenance: {
                pipelineVersion: ARTIFACT_PIPELINE_VERSION,
                queuedAt: now.toISOString(),
                operatorAudit: input.operatorAudit ?? null,
              } as any,
              maxAttempts: input.maxAttempts,
              nextRetryAt: now,
            } as any,
          });
        }
        return await tx.benchmarkRun.findUniqueOrThrow({
          where: { id: input.benchmarkRunId },
          include: PRISMA_RUN_INCLUDE,
        });
      }, { timeout: 30_000, maxWait: 30_000 });
      return normalizeBundle(run, 'ENCODED');
    },
    async claimNextQueuedQualityAnalysis(input) {
      const durationMs = input.leaseExpiresAt.getTime() - input.now.getTime();
      return await client.$transaction(async tx => {
        await lockCapacity(tx);
        const now = await databaseNow(tx);
        // Dead workers cannot keep poison jobs alive forever.
        await tx.$executeRawUnsafe('UPDATE "QualityAnalysis" SET status = \'FAILED\', "completedAt" = $1, "lastError" = \'Analysis lease expired at retry limit\', "leaseToken" = NULL, "leaseExpiresAt" = NULL WHERE status = \'PENDING\' AND "leaseExpiresAt" <= $1 AND "attemptCount" >= "maxAttempts"', now);
        await tx.$executeRawUnsafe('UPDATE "BenchmarkRun" r SET status = \'INVALID\', "statusReason" = \'Analysis retry limit exhausted after worker loss\', "decidedAt" = $1 WHERE r.status = \'PENDING\' AND EXISTS (SELECT 1 FROM "QualityAnalysis" q WHERE q."benchmarkRunId" = r.id AND q.status = \'FAILED\') AND NOT EXISTS (SELECT 1 FROM "QualityAnalysis" q WHERE q."benchmarkRunId" = r.id AND q.status IN (\'COMPLETE\', \'SUSPECT\', \'REJECTED\', \'PENDING\'))', now);
        const active = await tx.qualityAnalysis.count({ where: { status: 'PENDING', leaseExpiresAt: { gt: now } } });
        if (active >= config.analysisMaxConcurrent) return null;
        const candidate = await tx.qualityAnalysis.findFirst({ where: { status: 'PENDING', AND: [
          { OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }] },
          { OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } }] },
        ] }, orderBy: [{ createdAt: 'asc' }] });
        if (!candidate) return null;
        await tx.$queryRawUnsafe('SELECT id FROM "QualityAnalysis" WHERE id = $1 FOR UPDATE', candidate.id);
        const grantTime = await databaseNow(tx);
        const current = await tx.qualityAnalysis.findUniqueOrThrow({ where: { id: candidate.id } });
        if (current.status !== 'PENDING' || (current.leaseExpiresAt && current.leaseExpiresAt > grantTime) || (current.nextRetryAt && current.nextRetryAt > grantTime)) return null;
        const deadline = new Date(grantTime.getTime() + durationMs);
        await tx.qualityAnalysis.update({ where: { id: candidate.id }, data: { leaseToken: input.leaseToken,
          leaseExpiresAt: deadline, startedAt: grantTime, nextRetryAt: null, attemptCount: { increment: 1 } } });
        const run = await tx.benchmarkRun.findUniqueOrThrow({ where: { id: candidate.benchmarkRunId }, include: PRISMA_RUN_INCLUDE });
        const bundle = normalizeBundle(run, 'ENCODED');
        return { bundle, analysis: bundle.qualityAnalyses.find(a => a.id === candidate.id)! };
      }, { timeout: 30_000, maxWait: 30_000 });
    },
    async listUnanalyzedUploads() {
      const rows = await client.benchmarkRun.findMany({ where: { benchmarkProtocol: { protocolVersion: SERVER_CANONICAL_PROTOCOL_VERSION }, artifacts: { some: { role: 'ENCODED', storageState: 'UPLOADED', qualityAnalyses: { none: {} } } } }, include: PRISMA_RUN_INCLUDE, orderBy: { createdAt: 'asc' }, take: 10 });
      return rows.map(row => normalizeBundle(row, 'ENCODED'));
    },
    async renewAnalysisLease(analysisId, token, deadline) {
      const extensionMs = Math.max(1, deadline.getTime() - Date.now());
      return await client.$transaction(async tx => {
        await tx.$queryRawUnsafe('SELECT id FROM "QualityAnalysis" WHERE id = $1 FOR UPDATE', analysisId);
        const count = await tx.$executeRawUnsafe('UPDATE "QualityAnalysis" SET "leaseExpiresAt" = (clock_timestamp() AT TIME ZONE \'UTC\') + ($3 * interval \'1 millisecond\') WHERE id = $1 AND status = \'PENDING\' AND "leaseToken" = $2 AND "leaseExpiresAt" > (clock_timestamp() AT TIME ZONE \'UTC\')', analysisId, token, extensionMs);
        return count === 1;
      }, { timeout: 30_000, maxWait: 30_000 });
    },
    async completeDerivedRecompute(analysisId, observedUpdatedAt, error) {
      await client.qualityAnalysis.updateMany({ where: { id: analysisId, updatedAt: observedUpdatedAt }, data: { recomputePending: Boolean(error), recomputeLastError: error ?? null } as any });
    },
    async retryDerivedRecomputes(callback) {
      const jobs = await client.qualityAnalysis.findMany({ where: { recomputePending: true } as any, orderBy: { updatedAt: 'asc' }, take: 10 });
      const active = loadActiveRecommendationContextIdentity();
      if (active && jobs.length < 10) {
        const dirty = await client.$queryRawUnsafe<Array<{ id: string }>>(`SELECT DISTINCT representative.id FROM "DerivedResult" d JOIN "ScoreContext" c ON c.id = d."scoreContextId"
          JOIN "BenchmarkProtocol" b ON b.id = d."benchmarkProtocolId"
          LEFT JOIN "DerivedResultGroupDependency" dependency ON dependency."derivedResultId" = d.id
          JOIN LATERAL (SELECT a.id FROM "QualityAnalysis" a JOIN "BenchmarkRun" r ON r.id = a."benchmarkRunId"
            WHERE r."benchmarkProtocolId" = d."benchmarkProtocolId" AND r."workloadId" = d."workloadId" AND r."recipeId" = d."recipeId" AND r."environmentId" = d."environmentId" AND a."metricModelId" = c."qualityModelId"
            ORDER BY a."createdAt" DESC, a.id DESC LIMIT 1) representative ON true
          WHERE ((b."protocolVersion" = '7.1' AND (dependency."invalidatedAt" IS NOT NULL OR d."evidenceSummary"->'measurementGroupSnapshot'->>'version' IS DISTINCT FROM $5))
            OR (b."protocolVersion" <> '7.1' AND d."invalidatedAt" IS NOT NULL)) AND d.kind = 'WORKLOAD' AND c."contextVersion" = $1 AND c."formulaVersion" = $2 AND c."qualityModelId" = $3 AND c."referenceFrontier"->>'contextHash' = $4
          LIMIT 10`, active.contextVersion, active.formulaVersion, active.qualityModelId, active.hash, MEASUREMENT_GROUP_STATE_VERSION);
        const extra = await client.qualityAnalysis.findMany({ where: { id: { in: dirty.map(row => row.id).filter(id => !jobs.some(job => job.id === id)) } } });
        jobs.push(...extra.slice(0, 10 - jobs.length));
      }
      for (const job of jobs) {
        try {
          await callback({ benchmarkRunId: job.benchmarkRunId, artifactId: job.artifactId!, metricModelId: job.metricModelId, analysisWorkerVersion: job.analysisWorkerVersion });
          await client.qualityAnalysis.updateMany({ where: { id: job.id, updatedAt: job.updatedAt }, data: { recomputePending: false, recomputeLastError: null } as any });
        } catch (error) {
          await client.qualityAnalysis.updateMany({ where: { id: job.id, updatedAt: job.updatedAt }, data: { recomputePending: true, recomputeLastError: normalizeError(error) } as any });
        }
      }
    },
    async markQualityAnalysisRetry(input) {
      const run = await client.$transaction(async (tx) => {
        await lockOwnedAnalysis(tx, input.analysisId, input.leaseToken);
        await tx.qualityAnalysis.update({
          where: { id: input.analysisId },
          data: {
            status: 'PENDING',
            leaseToken: null,
            leaseExpiresAt: null,
            nextRetryAt: input.nextRetryAt,
            lastError: input.errorMessage,
            lastErrorAt: new Date(),
          } as any,
        });
        return await tx.benchmarkRun.findUniqueOrThrow({
          where: { id: input.benchmarkRunId },
          include: PRISMA_RUN_INCLUDE,
        });
      }, { timeout: 30_000, maxWait: 30_000 });
      return normalizeBundle(run, 'ENCODED');
    },
    async markQualityAnalysisFailed(input) {
      const run = await client.$transaction(async (tx) => {
        await lockOwnedAnalysis(tx, input.analysisId, input.leaseToken);
        await tx.qualityAnalysis.update({
          where: { id: input.analysisId },
          data: {
            status: 'FAILED',
            leaseToken: null,
            leaseExpiresAt: null,
            nextRetryAt: null,
            completedAt: new Date(),
            lastError: input.errorMessage,
            lastErrorAt: new Date(),
          } as any,
        });
        const successfulCount = await tx.qualityAnalysis.count({
          where: {
            benchmarkRunId: input.benchmarkRunId,
            status: { in: ['COMPLETE', 'SUSPECT', 'REJECTED'] },
          },
        });
        if (successfulCount === 0) {
          await tx.benchmarkRun.update({
            where: { id: input.benchmarkRunId },
            data: {
              status: 'INVALID',
              statusReason: input.errorMessage,
              decidedAt: new Date(),
            },
          });
        }
        return await tx.benchmarkRun.findUniqueOrThrow({
          where: { id: input.benchmarkRunId },
          include: PRISMA_RUN_INCLUDE,
        });
      }, { timeout: 30_000, maxWait: 30_000 });
      return normalizeBundle(run, 'ENCODED');
    },
    async countArtifactsByStates(states) {
      return await client.artifact.count({
        where: { storageState: { in: states as any[] } },
      });
    },
    async countQualityAnalysesByStatuses(statuses) {
      return await client.qualityAnalysis.count({
        where: { status: { in: statuses as any[] } },
      });
    },
    async sumArtifactBytesByStates(states) {
      const result = await client.artifact.aggregate({
        where: {
          storageState: { in: states as any[] },
          byteSize: { not: null },
        },
        _sum: { byteSize: true },
      });
      return result._sum.byteSize ?? 0;
    },
    async saveAuthoritativeAnalysis(input) {
      const run = await client.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock($1)', 714555);
        const owned = await lockOwnedAnalysis(tx, input.analysisId, input.leaseToken);
        await tx.qualityAnalysis.update({
          where: { id: input.analysisId },
          data: {
            artifactId: input.artifactId,
            status: input.result.analysisStatus,
            metricModelId: input.result.metricModelId,
            qualityContextId: input.result.qualityContextId,
            analysisWorkerVersion: input.result.analysisWorkerVersion,
            analysisProvenance: { ...input.result.analysisProvenance, operatorAudit: asJsonObject(owned[0]?.analysisProvenance)?.operatorAudit ?? null, queuedAt: asJsonObject(owned[0]?.analysisProvenance)?.queuedAt ?? null } as any,
            vmafMean: input.result.vmafMean,
            vmafMedian: input.result.vmafMedian,
            vmafP1: input.result.vmafP1,
            vmafP5: input.result.vmafP5,
            vmafMin: input.result.vmafMin,
            vmafMax: input.result.vmafMax,
            vmafStdDev: input.result.vmafStdDev,
            vmafHarmonicMean: input.result.vmafHarmonicMean,
            worstFrameIndex: input.result.worstFrameIndex,
            worstFrameTimestampMs: input.result.worstFrameTimestampMs,
            belowThresholdFractions: input.result.belowThresholdFractions as any,
            vmafDistribution: input.result.vmafDistribution as any,
            xpsnr: input.result.xpsnr,
            ssim: input.result.ssim,
            psnr: input.result.psnr,
            videoBitrateBps: input.result.videoBitrateBps,
            videoPayloadBytes: input.result.videoPayloadBytes,
            videoPacketCount: input.result.videoPacketCount,
            measuredDurationSeconds: input.result.measuredDurationSeconds,
            bitrateMethod: input.result.bitrateMethod,
            containerBitrateBps: input.result.containerBitrateBps,
            fileSizeBytes: input.result.fileSizeBytes,
            recomputePending: true,
            nextRetryAt: null,
            leaseToken: null,
            leaseExpiresAt: null,
            completedAt: new Date(),
            lastError: null,
            lastErrorAt: null,
          } as any,
        });
        await tx.benchmarkRun.update({
          where: { id: input.benchmarkRunId },
          data: {
            status: input.result.runStatus,
            statusReason: input.result.runStatusReason,
            decidedAt: new Date(),
          },
        });
        await tx.artifact.update({
          where: { id: input.artifactId },
          data: {
            storageState: input.result.artifactState,
            stateReason: input.result.artifactStateReason ?? null,
            stateDetails: input.result.artifactStateDetails as any,
            verifiedAt: input.result.artifactState === 'VERIFIED' || input.result.artifactState === 'RETAINED' ? new Date() : undefined,
            retainedAt: input.result.artifactState === 'RETAINED' ? new Date() : undefined,
          } as any,
        });
        return await tx.benchmarkRun.findUniqueOrThrow({
          where: { id: input.benchmarkRunId },
          include: PRISMA_RUN_INCLUDE,
        });
      }, { timeout: 30_000, maxWait: 30_000 });
      return normalizeBundle(run, 'ENCODED');
    },
  };
}
