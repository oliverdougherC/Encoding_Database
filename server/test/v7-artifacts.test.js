import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import net from 'node:net';
import { Readable } from 'node:stream';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  ArtifactPipelineService,
  buildDiagnosticFilterInputs,
  createArtifactPipelineRouter,
  inferBitDepth,
  inferMediaContainerFromFormatName,
  mergeArtifactPipelineConfig,
  startArtifactPipelineBackgroundWork,
} from '../dist/v7/artifacts.js';
import { createDefaultDerivedRecomputeCallback } from '../dist/v7/artifacts.js';
import {
  DEFAULT_ANALYZER_VERSION,
  SERVER_CANONICAL_MINIMUM_CLIENT_VERSION,
  SERVER_CANONICAL_OUTPUT_RULES,
  SERVER_CANONICAL_PROTOCOL_VERSION,
  SERVER_CANONICAL_RECIPE_RULES,
} from '../dist/v7/artifacts.js';
import {
  buildEnvironmentFingerprint,
  buildRecipeFingerprint,
} from '../dist/v7/persistence.js';
import { resolveQualityAnalysisExecutionPlan } from '../dist/qualityAnalysis.js';
import { loadAuthoritativeSuiteManifest } from '../dist/v7/suite.js';
import { nativeProcessSignal } from '../dist/v7/nativeProcess.js';

const ARTIFACT_BYTES = Buffer.from('artifact-data');
const ARTIFACT_SHA256 = '682709f36991fd3910d7343e6264dd5510bf02005fa6503a4878ff17530751d8';
const SUITE_MANIFEST = loadAuthoritativeSuiteManifest();
const PRIMARY_CLIP = SUITE_MANIFEST.clips[0];
const PRIMARY_QUALITY_PLAN = resolveQualityAnalysisExecutionPlan({
  width: PRIMARY_CLIP.media.width,
  height: PRIMARY_CLIP.media.height,
  frameRate: PRIMARY_CLIP.media.frameRate.numerator / PRIMARY_CLIP.media.frameRate.denominator,
  dynamicRange: 'sdr',
}, 'unit-test-model.json');

test('artifact configuration rejects invalid resource budgets without losing intentional zero values', () => {
  for (const key of ['maxArtifactBytes', 'maxConcurrentUploads', 'maxPendingArtifacts', 'maxPendingAnalyses', 'analysisMaxConcurrent', 'analysisMaxAttempts', 'authRateLimitMax', 'uploadRateLimitMax', 'authRateLimitWindowMs', 'uploadRateLimitWindowMs', 'uploadTokenTtlMs', 'analysisPollIntervalMs', 'analysisLeaseMs']) {
    for (const value of [NaN, Infinity, -1, 0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => mergeArtifactPipelineConfig({ [key]: value }), new RegExp(key));
    }
  }
  for (const key of ['storageQuotaBytes', 'storageReserveBytes', 'analysisRetryBackoffMs']) {
    for (const value of [NaN, Infinity, -1, 1.5]) assert.throws(() => mergeArtifactPipelineConfig({ [key]: value }), new RegExp(key));
  }
  assert.throws(() => mergeArtifactPipelineConfig({ storageQuotaBytes: 0 }), /storageQuotaBytes/);
  const config = mergeArtifactPipelineConfig({ storageReserveBytes: 0, analysisRetryBackoffMs: 0, storageQuotaBytes: null });
  assert.equal(config.storageReserveBytes, 0);
  assert.equal(config.analysisRetryBackoffMs, 0);
  assert.equal(config.storageQuotaBytes, null);
  assert.throws(() => new ArtifactPipelineService({}, {}, { ...config, maxConcurrentUploads: NaN }, SUITE_MANIFEST), /maxConcurrentUploads/, 'direct service construction must enforce the same resource limits');
  assert.throws(() => mergeArtifactPipelineConfig({ analysisPollIntervalMs: 2_147_483_648 }), /timer delay/);
  for (const key of ['ARTIFACT_UPLOAD_DEADLINE_MS', 'ARTIFACT_NATIVE_TIMEOUT_MS', 'ARTIFACT_PROBE_TIMEOUT_MS', 'ARTIFACT_RESERVATION_MS']) {
    const prior = process.env[key];
    try {
      for (const value of ['NaN', 'Infinity', '0', '1.5', '86400001']) {
        process.env[key] = value;
        assert.throws(() => mergeArtifactPipelineConfig(undefined), new RegExp(key));
      }
    } finally {
      if (prior === undefined) delete process.env[key]; else process.env[key] = prior;
    }
  }
});

test('production artifact configuration fails closed on missing secrets, unlimited storage and disabled media validation', () => {
  const prior = { NODE_ENV: process.env.NODE_ENV, ARTIFACT_UPLOAD_SECRET: process.env.ARTIFACT_UPLOAD_SECRET, ARTIFACT_STORAGE_QUOTA_BYTES: process.env.ARTIFACT_STORAGE_QUOTA_BYTES };
  process.env.NODE_ENV = 'production';
  delete process.env.ARTIFACT_UPLOAD_SECRET;
  delete process.env.ARTIFACT_STORAGE_QUOTA_BYTES;
  try {
    assert.throws(() => mergeArtifactPipelineConfig(undefined), /ARTIFACT_UPLOAD_SECRET/);
    const valid = { uploadTokenSecret: 'f'.repeat(64), storageQuotaBytes: 10 * 1024 ** 3 };
    for (const secret of ['short', 'encodingdb-artifact-secret-dev-only', 'replace_me'.repeat(8), 'production-placeholder-secret'.repeat(3)]) {
      assert.throws(() => mergeArtifactPipelineConfig({ ...valid, uploadTokenSecret: secret }), /ARTIFACT_UPLOAD_SECRET/);
    }
    assert.throws(() => mergeArtifactPipelineConfig({ ...valid, storageQuotaBytes: null }), /storageQuotaBytes/);
    assert.throws(() => mergeArtifactPipelineConfig({ ...valid, validateMediaBeforePublish: false }), /validateMediaBeforePublish/);
    assert.equal(mergeArtifactPipelineConfig(valid).storageQuotaBytes, valid.storageQuotaBytes);
    process.env.ARTIFACT_UPLOAD_SECRET = valid.uploadTokenSecret;
    for (const quota of ['NaN', 'Infinity', '-1', '0', '1.5']) {
      process.env.ARTIFACT_STORAGE_QUOTA_BYTES = quota;
      assert.throws(() => mergeArtifactPipelineConfig(undefined), /storageQuotaBytes/);
    }
  } finally {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('diagnostic filter inputs restore source cadence after timestamp normalization for both streams', () => {
  for (const frameRate of [24, 60, 30000 / 1001]) {
    const chains = buildDiagnosticFilterInputs(frameRate).split(';');
    assert.equal(chains.length, 2);
    for (const [index, label] of ['distorted', 'reference'].entries()) {
      assert.ok(chains[index].startsWith(`[${index}:v]fps=${frameRate},`));
      assert.ok(chains[index].endsWith(`setpts=N/(${frameRate}*TB),fps=${frameRate}[${label}]`));
    }
  }
});

test('diagnostic filter inputs reject invalid source cadence before constructing an FFmpeg graph', () => {
  for (const frameRate of [0, -24, NaN, Infinity, -Infinity]) {
    assert.throws(() => buildDiagnosticFilterInputs(frameRate), /finite positive number/);
  }
});

test('ffprobe MOV-family aliases normalize to the canonical MP4 container', () => {
  assert.equal(inferMediaContainerFromFormatName('mov,mp4,m4a,3gp,3g2,mj2'), 'mp4');
  assert.equal(inferMediaContainerFromFormatName('matroska,webm'), 'mkv');
});

test('ffprobe pixel formats infer component depth instead of chroma digits', () => {
  assert.equal(inferBitDepth('yuv420p', 0), 8);
  assert.equal(inferBitDepth('yuv422p10le', 0), 10);
  assert.equal(inferBitDepth('gbrp12le', null), 12);
  assert.equal(inferBitDepth('p010le', null), 10);
  assert.equal(inferBitDepth('yuv420p', 8), 8);
});

const CAN_BIND_LOOPBACK = await new Promise((resolve) => {
  const probe = net.createServer();
  probe.once('error', () => resolve(false));
  probe.listen(0, '127.0.0.1', () => {
    probe.close(() => resolve(true));
  });
});

function createFixtureCatalog() {
  const recipeIdentity = {
    codecFamily: 'h264',
    encoderImplementation: 'libx264',
    preset: 'medium',
    pixelFormat: 'yuv420p',
    bitDepth: 8,
    chromaSubsampling: '4:2:0',
    containerFormat: 'mp4',
    requestedRateControl: {
      mode: 'crf',
      qualityValue: 23,
    },
    effectiveRateControl: {
      mode: 'crf',
      qualityValue: 23,
    },
  };
  const environmentIdentity = {
    cpuModel: 'Test CPU',
    cpuArchitecture: 'x86_64',
    physicalMemoryBytes: 68719476736,
    osName: 'TestOS',
    osVersion: '1.0',
    ffmpegBuildFingerprint: 'ffmpeg-build-test',
    ffmpegVersion: 'n7.1',
    clientVersion: SERVER_CANONICAL_MINIMUM_CLIENT_VERSION,
  };
  return {
    protocol: {
      protocolVersion: SERVER_CANONICAL_PROTOCOL_VERSION,
      sourceSuiteVersion: SUITE_MANIFEST.suiteVersion,
      minimumClientVersion: SERVER_CANONICAL_MINIMUM_CLIENT_VERSION,
      metricWorkerVersion: DEFAULT_ANALYZER_VERSION,
      canonicalRecipeRules: SERVER_CANONICAL_RECIPE_RULES,
      canonicalOutputRules: SERVER_CANONICAL_OUTPUT_RULES,
      state: 'ACTIVE',
    },
    suiteManifest: SUITE_MANIFEST,
    clip: PRIMARY_CLIP,
    recipe: {
      identity: recipeIdentity,
      ...buildRecipeFingerprint(recipeIdentity),
    },
    environment: {
      identity: environmentIdentity,
      ...buildEnvironmentFingerprint(environmentIdentity),
    },
  };
}

class MemoryPersistence {
  constructor(fixtures, options = {}) {
    this.fixtures = fixtures;
    this.options = options;
    this.protocols = new Map();
    this.testClips = new Map();
    this.recipes = new Map();
    this.environments = new Map();
    this.runs = new Map();
    this.runIdsByPayloadHash = new Map();
    this.analysisIdsByKey = new Map();
    this.nextProtocolId = 1;
    this.nextTestClipId = 1;
    this.nextRecipeId = 1;
    this.nextEnvironmentId = 1;
    this.nextRunId = 1;
    this.nextArtifactId = 1;
    this.nextAnalysisId = 1;
    this.activeClaimCalls = 0;
    this.maxConcurrentClaimCalls = 0;
  }

  cloneBundle(record, role = 'ENCODED') {
    const artifact = record.artifacts.find((entry) => entry.role === role);
    assert.ok(artifact, `Missing artifact ${role}`);
    return {
      run: structuredClone(record.run),
      artifact: structuredClone(artifact),
      qualityAnalyses: structuredClone(record.qualityAnalyses),
    };
  }

  protocolKey(input) {
    return `${input.protocolVersion}:${input.sourceSuiteVersion}:${input.metricWorkerVersion}`;
  }

  async resolveOrBootstrapBenchmarkProtocol(input) {
    const key = this.protocolKey(input);
    const existing = this.protocols.get(key);
    if (existing) {
      assert.equal(JSON.stringify(existing.canonicalRecipeRules), JSON.stringify(input.canonicalRecipeRules));
      assert.equal(JSON.stringify(existing.canonicalOutputRules), JSON.stringify(input.canonicalOutputRules));
      assert.equal(existing.minimumClientVersion, input.minimumClientVersion);
      return structuredClone(existing);
    }
    const created = {
      id: `protocol-${this.nextProtocolId++}`,
      ...structuredClone(input),
      state: 'ACTIVE',
    };
    this.protocols.set(key, created);
    return structuredClone(created);
  }

  async upsertCanonicalTestClip(input) {
    const key = `${input.suiteId}:${input.suiteVersion}:${input.clipKey}`;
    const existing = this.testClips.get(key);
    const record = existing ?? {
      id: `clip-${this.nextTestClipId++}`,
      ...structuredClone(input),
    };
    this.testClips.set(key, record);
    return {
      id: record.id,
      sha256: record.sha256,
      workloadId: record.workloadId,
      displayName: record.displayName,
      sourceProvenance: record.sourceProvenance,
      exactFrameCount: record.exactFrameCount,
      exactDurationSeconds: record.exactDurationSeconds,
      frameRateNumerator: record.frameRateNumerator,
      frameRateDenominator: record.frameRateDenominator,
      width: record.width,
      height: record.height,
      pixelFormat: record.pixelFormat,
      bitDepth: record.bitDepth,
      chromaSubsampling: record.chromaSubsampling,
    };
  }

  async resolveOrBootstrapRecipe(input) {
    const fingerprint = buildRecipeFingerprint(input.identity);
    assert.equal(fingerprint.fingerprint, input.fingerprint);
    if (input.canonicalJson !== undefined) {
      assert.equal(JSON.stringify(JSON.parse(fingerprint.canonicalJson)), JSON.stringify(input.canonicalJson));
    }
    const existing = this.recipes.get(input.fingerprint);
    if (existing) return structuredClone(existing);
    const created = {
      id: `recipe-${this.nextRecipeId++}`,
      fingerprint: fingerprint.fingerprint,
      canonicalJson: JSON.parse(fingerprint.canonicalJson),
      codecFamily: fingerprint.normalized.codecFamily,
      encoderImplementation: fingerprint.normalized.encoderImplementation,
      pixelFormat: fingerprint.normalized.pixelFormat,
      bitDepth: fingerprint.normalized.bitDepth,
      chromaSubsampling: fingerprint.normalized.chromaSubsampling,
      containerFormat: fingerprint.normalized.containerFormat,
    };
    this.recipes.set(input.fingerprint, created);
    return structuredClone(created);
  }

  async resolveOrBootstrapEnvironment(input) {
    const fingerprint = buildEnvironmentFingerprint(input.identity);
    assert.equal(fingerprint.fingerprint, input.fingerprint);
    if (input.canonicalJson !== undefined) {
      assert.equal(JSON.stringify(JSON.parse(fingerprint.canonicalJson)), JSON.stringify(input.canonicalJson));
    }
    const existing = this.environments.get(input.fingerprint);
    if (existing) return structuredClone(existing);
    const created = {
      id: `environment-${this.nextEnvironmentId++}`,
      fingerprint: fingerprint.fingerprint,
      canonicalJson: JSON.parse(fingerprint.canonicalJson),
      clientVersion: fingerprint.normalized.clientVersion,
      ffmpegVersion: fingerprint.normalized.ffmpegVersion,
    };
    this.environments.set(input.fingerprint, created);
    return structuredClone(created);
  }

  async createOrFetchRun(input) {
    const existingRunId = this.runIdsByPayloadHash.get(input.payloadHash);
    if (existingRunId) {
      return { bundle: this.cloneBundle(this.runs.get(existingRunId)), created: false };
    }

    const runId = `run-${this.nextRunId++}`;
    const artifactId = `artifact-${this.nextArtifactId++}`;
    const run = {
      id: runId,
      benchmarkProtocolId: input.benchmarkProtocolId,
      testClipId: input.testClipId,
      workloadId: input.workloadId,
      recipeId: input.recipeId,
      environmentId: input.environmentId,
      payloadHash: input.payloadHash,
      inputHash: input.inputHash ?? null,
      campaignId: input.campaignId ?? null,
      repetitionGroupId: input.repetitionGroupId ?? null,
      repetitionIndex: input.repetitionIndex ?? null,
      encodeWallTimeMs: input.encodeWallTimeMs ?? null,
      encodeFps: input.encodeFps ?? null,
      sourceFps: input.sourceFps ?? null,
      realTimeRatio: input.realTimeRatio ?? null,
      sourceFrameCount: input.sourceFrameCount ?? null,
      encodedFrameCount: input.encodedFrameCount ?? null,
      telemetry: input.telemetry ?? null,
      telemetrySources: input.telemetrySources ?? null,
      telemetryMissing: input.telemetryMissing ?? null,
      energyDomains: input.energyDomains ?? null,
      decodeBenchmark: input.decodeBenchmark ?? null,
      preRunEnvironmentCheck: input.preRunEnvironmentCheck ?? null,
      ffmpegProgressTelemetry: input.ffmpegProgressTelemetry ?? null,
      clientQualityDebug: input.clientQualityDebug ?? null,
      status: 'PENDING',
      statusReason: null,
      benchmarkProtocol: [...this.protocols.values()].find((entry) => entry.id === input.benchmarkProtocolId),
      testClip: [...this.testClips.values()].find((entry) => entry.id === input.testClipId),
      recipe: [...this.recipes.values()].find((entry) => entry.id === input.recipeId),
      environment: [...this.environments.values()].find((entry) => entry.id === input.environmentId),
    };
    const artifact = {
      id: artifactId,
      benchmarkRunId: runId,
      role: input.artifact.role,
      sha256: input.artifact.sha256,
      byteSize: input.artifact.byteSize,
      storageState: 'PENDING',
      storageProvider: null,
      storageBucket: null,
      storageKey: null,
      storageUrl: null,
      mediaContainer: input.artifact.mediaContainer ?? null,
      stateReason: null,
      stateDetails: null,
      uploadedAt: null,
      verifiedAt: null,
      retainedAt: null,
      deletedAt: null,
    };
    const record = { run, artifacts: [artifact], qualityAnalyses: [] };
    this.runs.set(runId, record);
    this.runIdsByPayloadHash.set(input.payloadHash, runId);
    return { bundle: this.cloneBundle(record), created: true };
  }

  async getRunArtifact(benchmarkRunId, role) {
    const record = this.runs.get(benchmarkRunId);
    return record ? this.cloneBundle(record, role) : null;
  }

  async getArtifactBySha256(sha256) {
    for (const record of this.runs.values()) {
      for (const artifact of record.artifacts) {
        if (artifact.sha256 === sha256) return structuredClone(artifact);
      }
    }
    return null;
  }

  async markArtifactUploaded(input) {
    const record = this.runs.get(this.findRunIdByArtifactId(input.artifactId));
    const artifact = record.artifacts.find((entry) => entry.id === input.artifactId);
    Object.assign(artifact, {
      sha256: input.sha256,
      byteSize: input.byteSize,
      mediaContainer: input.mediaContainer,
      storageState: 'UPLOADED',
      storageProvider: input.storageProvider,
      storageBucket: input.storageBucket,
      storageKey: input.storageKey,
      storageUrl: input.storageUrl,
      stateReason: null,
      stateDetails: {
        ...(artifact.stateDetails && typeof artifact.stateDetails === 'object' && !Array.isArray(artifact.stateDetails) ? artifact.stateDetails : {}),
        ...(input.stateDetails ?? {}),
      },
      uploadedAt: new Date(),
    });
    return this.cloneBundle(record);
  }

  async markArtifactState(input) {
    const record = this.runs.get(this.findRunIdByArtifactId(input.artifactId));
    const artifact = record.artifacts.find((entry) => entry.id === input.artifactId);
    artifact.storageState = input.storageState;
    artifact.stateReason = input.stateReason ?? null;
    artifact.stateDetails = {
      ...(artifact.stateDetails && typeof artifact.stateDetails === 'object' && !Array.isArray(artifact.stateDetails) ? artifact.stateDetails : {}),
      ...(input.stateDetails ?? {}),
    };
    if (input.storageState === 'REJECTED') {
      record.run.status = 'REJECTED';
      record.run.statusReason = input.stateReason ?? 'Encoded artifact rejected';
    }
    if (input.storageState === 'VERIFIED') artifact.verifiedAt = new Date();
    if (input.storageState === 'RETAINED') artifact.retainedAt = new Date();
    if (input.storageState === 'DELETED') artifact.deletedAt = new Date();
    return this.cloneBundle(record);
  }

  async requeueRejectedArtifact(input) {
    const record = this.runs.get(this.findRunIdByArtifactId(input.artifactId));
    const artifact = record.artifacts.find((entry) => entry.id === input.artifactId);
    if (artifact.storageState !== 'REJECTED') throw new Error('Only REJECTED artifacts can be requeued by an operator');
    artifact.stateDetails = { operatorRequeue: { operator: input.operator, reason: input.reason,
      priorStateReason: artifact.stateReason, priorStateDetails: artifact.stateDetails } };
    artifact.storageState = 'PENDING';
    artifact.stateReason = 'OPERATOR_REQUEUED';
    artifact.storageKey = null;
    artifact.storageUrl = null;
    record.run.status = 'PENDING';
    record.run.statusReason = 'Encoded artifact requeued by operator for validated reupload';
    return this.cloneBundle(record);
  }

  async getQualityAnalysis(benchmarkRunId, metricModelId, analysisWorkerVersion) {
    const record = this.runs.get(benchmarkRunId);
    return structuredClone(
      record?.qualityAnalyses.find((entry) => (
        entry.metricModelId === metricModelId && entry.analysisWorkerVersion === analysisWorkerVersion
      )) ?? null,
    );
  }

  async ensureQualityAnalysisQueued(input) {
    const record = this.runs.get(input.benchmarkRunId);
    const now = new Date();
    const existing = record.qualityAnalyses.find((entry) => (
      entry.metricModelId === input.metricModelId && entry.analysisWorkerVersion === input.analysisWorkerVersion
    ));
    if (existing) {
      existing.status = 'PENDING';
      existing.artifactId = input.artifactId;
      existing.maxAttempts = input.maxAttempts;
      existing.nextRetryAt = now;
      existing.completedAt = null;
      existing.leaseToken = null;
      existing.leaseExpiresAt = null;
      existing.lastError = null;
      existing.lastErrorAt = null;
      existing.updatedAt = now;
    } else {
      const id = `analysis-${this.nextAnalysisId++}`;
      this.analysisIdsByKey.set(`${input.benchmarkRunId}:${input.metricModelId}:${input.analysisWorkerVersion}`, id);
      record.qualityAnalyses.push({
        id,
        benchmarkRunId: input.benchmarkRunId,
        artifactId: input.artifactId,
        createdAt: now,
        updatedAt: now,
        status: 'PENDING',
        metricModelId: input.metricModelId,
        qualityContextId: null,
        analysisWorkerVersion: input.analysisWorkerVersion,
        analysisProvenance: { queued: true },
        vmafMean: null,
        vmafMedian: null,
        vmafP1: null,
        vmafP5: null,
        vmafMin: null,
        vmafMax: null,
        vmafStdDev: null,
        vmafHarmonicMean: null,
        worstFrameIndex: null,
        worstFrameTimestampMs: null,
        belowThresholdFractions: null,
        vmafDistribution: null,
        xpsnr: null,
        ssim: null,
        psnr: null,
        videoBitrateBps: null,
        videoPayloadBytes: null,
        videoPacketCount: null,
        measuredDurationSeconds: null,
        bitrateMethod: null,
        containerBitrateBps: null,
        fileSizeBytes: null,
        attemptCount: 0,
        maxAttempts: input.maxAttempts,
        nextRetryAt: now,
        leaseToken: null,
        leaseExpiresAt: null,
        startedAt: null,
        completedAt: null,
        lastError: null,
        lastErrorAt: null,
      });
    }
    return this.cloneBundle(record);
  }

  async claimNextQueuedQualityAnalysis(input) {
    this.activeClaimCalls += 1;
    this.maxConcurrentClaimCalls = Math.max(this.maxConcurrentClaimCalls, this.activeClaimCalls);
    try {
      if (this.options.beforeClaim) {
        await this.options.beforeClaim({
          activeClaimCalls: this.activeClaimCalls,
          maxConcurrentClaimCalls: this.maxConcurrentClaimCalls,
          input,
        });
      }
      for (const record of this.runs.values()) {
        const analysis = record.qualityAnalyses.find((entry) => (
          entry.status === 'PENDING'
          && (!entry.nextRetryAt || entry.nextRetryAt <= input.now)
          && (!entry.leaseExpiresAt || entry.leaseExpiresAt <= input.now)
        ));
        if (!analysis) continue;
        analysis.attemptCount += 1;
        analysis.leaseToken = input.leaseToken;
        analysis.leaseExpiresAt = input.leaseExpiresAt;
        analysis.startedAt = input.now;
        analysis.nextRetryAt = null;
        analysis.updatedAt = new Date();
        return {
          bundle: this.cloneBundle(record),
          analysis: structuredClone(analysis),
        };
      }
      return null;
    } finally {
      this.activeClaimCalls = Math.max(0, this.activeClaimCalls - 1);
    }
  }

  async markQualityAnalysisRetry(input) {
    const record = this.runs.get(input.benchmarkRunId);
    const analysis = record.qualityAnalyses.find((entry) => entry.id === input.analysisId);
    analysis.status = 'PENDING';
    analysis.nextRetryAt = input.nextRetryAt;
    analysis.leaseToken = null;
    analysis.leaseExpiresAt = null;
    analysis.lastError = input.errorMessage;
    analysis.lastErrorAt = new Date();
    analysis.updatedAt = new Date();
    return this.cloneBundle(record);
  }

  async markQualityAnalysisFailed(input) {
    const record = this.runs.get(input.benchmarkRunId);
    const analysis = record.qualityAnalyses.find((entry) => entry.id === input.analysisId);
    analysis.status = 'FAILED';
    analysis.nextRetryAt = null;
    analysis.leaseToken = null;
    analysis.leaseExpiresAt = null;
    analysis.completedAt = new Date();
    analysis.lastError = input.errorMessage;
    analysis.lastErrorAt = new Date();
    analysis.updatedAt = new Date();
    if (!record.qualityAnalyses.some((entry) => ['COMPLETE', 'SUSPECT', 'REJECTED'].includes(entry.status))) {
      record.run.status = 'INVALID';
      record.run.statusReason = input.errorMessage;
    }
    return this.cloneBundle(record);
  }

  async countArtifactsByStates(states) {
    let count = 0;
    for (const record of this.runs.values()) {
      count += record.artifacts.filter((entry) => states.includes(entry.storageState)).length;
    }
    return count;
  }

  async countQualityAnalysesByStatuses(states) {
    let count = 0;
    for (const record of this.runs.values()) {
      count += record.qualityAnalyses.filter((entry) => states.includes(entry.status)).length;
    }
    return count;
  }

  async sumArtifactBytesByStates(states) {
    let total = 0;
    for (const record of this.runs.values()) {
      for (const artifact of record.artifacts) {
        if (states.includes(artifact.storageState)) total += artifact.byteSize ?? 0;
      }
    }
    return total;
  }

  async saveAuthoritativeAnalysis(input) {
    const record = this.runs.get(input.benchmarkRunId);
    const now = new Date();
    const analysis = record.qualityAnalyses.find((entry) => entry.id === input.analysisId);
    Object.assign(analysis, structuredClone(input.result), {
      id: input.analysisId,
      benchmarkRunId: input.benchmarkRunId,
      artifactId: input.artifactId,
      status: input.result.analysisStatus,
      leaseToken: null,
      leaseExpiresAt: null,
      nextRetryAt: null,
      completedAt: now,
      lastError: null,
      lastErrorAt: null,
      updatedAt: now,
    });

    const artifact = record.artifacts.find((entry) => entry.id === input.artifactId);
    record.run.status = input.result.runStatus;
    record.run.statusReason = input.result.runStatusReason ?? null;
    artifact.storageState = input.result.artifactState;
    artifact.stateReason = input.result.artifactStateReason ?? null;
    artifact.stateDetails = input.result.artifactStateDetails ?? null;
    artifact.verifiedAt = artifact.verifiedAt ?? new Date();
    if (input.result.artifactState === 'RETAINED') {
      artifact.retainedAt = new Date();
    }
    return this.cloneBundle(record);
  }

  findRunIdByArtifactId(artifactId) {
    for (const [runId, record] of this.runs.entries()) {
      if (record.artifacts.some((artifact) => artifact.id === artifactId)) return runId;
    }
    throw new Error(`Unknown artifact ${artifactId}`);
  }
}

class FakeAnalyzer {
  constructor() {
    this.calls = [];
  }

  async analyze(input) {
    const version = input.requestedAnalysisWorkerVersion || 'worker-v1';
    this.calls.push({
      runId: input.bundle.run.id,
      version,
      clientQualityDebug: structuredClone(input.bundle.run.clientQualityDebug),
    });
    const vmafMean = version === 'worker-v2' ? 97.25 : 95.25;
    const vmafP5 = version === 'worker-v2' ? 92.25 : 90.25;
    return {
      metricModelId: PRIMARY_QUALITY_PLAN.metricModelId,
      qualityContextId: PRIMARY_QUALITY_PLAN.qualityContextId,
      analysisWorkerVersion: version,
      analysisStatus: 'COMPLETE',
      analysisProvenance: {
        pipelineVersion: 'test',
        workerVersion: version,
      },
      vmafMean,
      vmafMedian: vmafMean,
      vmafP1: vmafP5 - 2,
      vmafP5,
      vmafMin: vmafP5 - 4,
      vmafMax: vmafMean + 1,
      vmafStdDev: 1.5,
      vmafHarmonicMean: vmafMean - 0.25,
      worstFrameIndex: 12,
      worstFrameTimestampMs: 500,
      belowThresholdFractions: { '90.000000': { threshold: 90, count: 0, fraction: 0 } },
      vmafDistribution: { frameCount: 3, frames: [{ frameIndex: 0, timestampMs: 0, score: vmafMean }] },
      xpsnr: 41.5,
      ssim: 0.992,
      psnr: 45.1,
      videoBitrateBps: 2_222_222,
      videoPayloadBytes: 833_333,
      videoPacketCount: 72,
      measuredDurationSeconds: 3,
      bitrateMethod: 'ffprobe-video-packet-size-sum',
      containerBitrateBps: 2_333_333,
      fileSizeBytes: ARTIFACT_BYTES.length,
      runStatus: 'ACCEPTED',
      runStatusReason: null,
      artifactState: 'RETAINED',
      artifactStateReason: null,
      artifactStateDetails: {
        retainedBecause: 'accepted-corpus-small',
      },
    };
  }
}

class FailTwiceAnalyzer extends FakeAnalyzer {
  async analyze(input) {
    if (this.calls.length < 2) {
      this.calls.push({ runId: input.bundle.run.id, version: input.requestedAnalysisWorkerVersion });
      throw new Error('transient analyzer failure');
    }
    return await super.analyze(input);
  }
}

class AlwaysFailAnalyzer extends FakeAnalyzer {
  async analyze(input) {
    this.calls.push({ runId: input.bundle.run.id, version: input.requestedAnalysisWorkerVersion });
    throw new Error('authoritative analyzer is unavailable');
  }
}

class ConcurrencyTrackingAnalyzer extends FakeAnalyzer {
  constructor() {
    super();
    this.active = 0;
    this.maxActive = 0;
  }

  async analyze(input) {
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return await super.analyze(input);
    } finally {
      this.active -= 1;
    }
  }
}

async function startServer(router) {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use(router);
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Unexpected server address');
  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
  };
}

test('artifact routes hide unexpected server errors and reject malformed upload capabilities', async t => {
  if (!CAN_BIND_LOOPBACK) return t.skip('Loopback listen is unavailable in this runtime');
  const diagnostics = [];
  t.mock.method(console, 'error', (...args) => diagnostics.push(args.join(' ')));
  const router = createArtifactPipelineRouter({
    persistence: {
      getRunArtifact: async () => { throw new Error('database failure at /private/server/internal-path'); },
      claimNextQueuedQualityAnalysis: async () => null,
    },
    onDerivedRecompute: async () => {},
    config: { autoAnalyzeOnUpload: false },
  });
  const http = await startServer(router);
  t.after(() => new Promise(resolve => http.server.close(resolve)));
  const failed = await fetch(`${http.baseUrl}/v7/benchmark-runs/test/artifacts/ENCODED`);
  assert.equal(failed.status, 500);
  assert.deepEqual(await failed.json(), { error: 'Internal Server Error' });
  assert.ok(diagnostics.some(message => message.includes('/private/server/internal-path')), 'unexpected failures must remain diagnosable in server logs');
  for (const capability of ['malformed', 'invalid.invalid']) {
    const rejected = await fetch(`${http.baseUrl}/v7/artifact-uploads/${capability}`, { method: 'PUT', body: 'x', headers: { 'content-type': 'application/octet-stream' } });
    assert.equal(rejected.status, 401);
    assert.match((await rejected.json()).error, /upload token/i);
  }
});

async function createHarness(configOverrides = {}) {
  const fixtures = createFixtureCatalog();
  const persistence = new MemoryPersistence(fixtures);
  const analyzer = new FakeAnalyzer();
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'encodingdb-artifacts-test-'));
  const router = createArtifactPipelineRouter({
    persistence,
    analyzer,
    suiteManifest: fixtures.suiteManifest,
    onDerivedRecompute: async () => {},
    config: {
      uploadTokenSecret: 'test-secret',
      uploadTokenTtlMs: 30_000,
      maxArtifactBytes: 1024,
      allowedMimeTypes: new Set(['video/mp4']),
      authRateLimitWindowMs: 60_000,
      authRateLimitMax: 20,
      uploadRateLimitWindowMs: 60_000,
      uploadRateLimitMax: 20,
      storage: {
        rootDir: tempRoot,
        provider: 'localfs',
        bucket: null,
      },
      analyzerVersion: DEFAULT_ANALYZER_VERSION,
      autoAnalyzeOnUpload: true,
      ...configOverrides,
    },
  });
  startArtifactPipelineBackgroundWork();
  const http = await startServer(router);
  return {
    ...http,
    fixtures,
    persistence,
    analyzer,
    tempRoot,
    async close() {
      await new Promise((resolve) => http.server.close(resolve));
      await rm(tempRoot, { recursive: true, force: true });
    },
  };
}

async function waitForAnalysisState(baseUrl, benchmarkRunId, predicate, description) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const response = await requestJson(baseUrl, `/v7/benchmark-runs/${benchmarkRunId}/artifacts/ENCODED/analysis-status`);
    assert.equal(response.status, 200);
    const json = response.json;
    if (predicate(json)) {
      return json;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function requestJson(baseUrl, routePath, options = {}) {
  const target = new URL(routePath, baseUrl);
  return await new Promise((resolve, reject) => {
    let settled = false;
    const req = http.request({
      method: options.method ?? 'GET',
      hostname: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      headers: {
        connection: 'close',
        ...(options.headers ?? {}),
      },
    }, (res) => {
      const chunks = [];
      const expectedBytes = Number(res.headers['content-length'] || 0);
      const finish = () => {
        if (settled) return;
        settled = true;
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve({
          status: res.statusCode ?? 0,
          json: raw ? JSON.parse(raw) : null,
        });
        res.destroy();
      };
      res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      res.on('data', () => {
        if (expectedBytes > 0 && Buffer.concat(chunks).byteLength >= expectedBytes) {
          finish();
        }
      });
      res.on('end', finish);
      res.setTimeout(3_000, () => {
        if (!settled) {
          settled = true;
          reject(new Error(`${options.method ?? 'GET'} ${routePath} response timed out`));
          res.destroy();
        }
      });
    });
    req.setTimeout(3_000, () => {
      if (!settled) {
        settled = true;
        req.destroy(new Error(`${options.method ?? 'GET'} ${routePath} timed out`));
      }
    });
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function putArtifactUpload(baseUrl, token, body, contentType) {
  return await requestJson(baseUrl, `/v7/artifact-uploads/${token}`, {
    method: 'PUT',
    headers: {
      'content-type': contentType,
      'content-length': String(body.byteLength),
    },
    body,
  });
}

function buildRunBody(fixtures, overrides = {}) {
  return {
    benchmarkProtocol: {
      protocolVersion: fixtures.protocol.protocolVersion,
      sourceSuiteVersion: fixtures.protocol.sourceSuiteVersion,
      minimumClientVersion: fixtures.protocol.minimumClientVersion,
      canonicalRecipeRules: fixtures.protocol.canonicalRecipeRules,
      canonicalOutputRules: fixtures.protocol.canonicalOutputRules,
      metricWorkerVersion: fixtures.protocol.metricWorkerVersion,
    },
	    testClip: {
	      suiteId: fixtures.suiteManifest.suiteId,
	      suiteVersion: fixtures.suiteManifest.suiteVersion,
	      clipKey: fixtures.clip.id,
	      sha256: fixtures.clip.sha256,
	      workloadId: fixtures.clip.workloadId,
	    },
    recipe: {
      fingerprint: fixtures.recipe.fingerprint,
      canonicalJson: JSON.parse(fixtures.recipe.canonicalJson),
      identity: fixtures.recipe.identity,
    },
    environment: {
      fingerprint: fixtures.environment.fingerprint,
      canonicalJson: JSON.parse(fixtures.environment.canonicalJson),
      identity: fixtures.environment.identity,
    },
    preRunEnvironmentCheck: { overallValidity: { state: 'valid' }, environmentValidity: { state: 'valid' }, structuralValidity: { state: 'valid' } },
    payloadHash: overrides.payloadHash || 'a'.repeat(64),
	    workloadId: fixtures.clip.workloadId,
    expectedMetricModelId: PRIMARY_QUALITY_PLAN.metricModelId,
    inputHash: fixtures.clip.sha256,
    encodeTimerBoundary: 'ffmpeg-process-v1',
    physicalSourceId: 'test-physical-source-1',
    encodeWallTimeMs: 10_000,
    encodeFps: fixtures.clip.media.frameCount / 10,
    sourceFps: 24,
    realTimeRatio: (fixtures.clip.media.duration.numerator / fixtures.clip.media.duration.denominator) / 10,
    sourceFrameCount: fixtures.clip.media.frameCount,
    encodedFrameCount: fixtures.clip.media.frameCount,
    energyDomains: overrides.energyDomains,
    decodeBenchmark: overrides.decodeBenchmark,
    clientQualityDebug: overrides.clientQualityDebug ?? { vmafMean: 1.0, vmafP5: 0.5 },
    artifact: {
      role: 'ENCODED',
      sha256: overrides.sha256 || ARTIFACT_SHA256,
      byteSize: overrides.byteSize || ARTIFACT_BYTES.length,
      mediaContainer: 'mp4',
    },
  };
}

async function createRun(baseUrl, fixtures, overrides = {}) {
  const body = buildRunBody(fixtures, overrides);
  const response = await fetch(`${baseUrl}/v7/benchmark-runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await response.json();
  return { response, json, body };
}

async function createServiceHarness(configOverrides = {}, analyzerOverride = null, startBackground = true, persistenceOptions = {}) {
  const fixtures = createFixtureCatalog();
  const persistence = new MemoryPersistence(fixtures, persistenceOptions);
  const analyzer = analyzerOverride ?? new FakeAnalyzer();
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'encodingdb-artifacts-service-test-'));
  const config = {
    uploadTokenSecret: 'test-secret',
    uploadTokenTtlMs: 30_000,
    maxArtifactBytes: 1024,
    allowedMimeTypes: new Set(['video/mp4']),
    authRateLimitWindowMs: 60_000,
    authRateLimitMax: 20,
    uploadRateLimitWindowMs: 60_000,
    uploadRateLimitMax: 20,
    maxConcurrentUploads: 4,
    maxPendingArtifacts: 100,
    maxPendingAnalyses: 100,
    storage: {
      rootDir: tempRoot,
      provider: 'localfs',
      bucket: null,
    },
    storageQuotaBytes: null,
    storageReserveBytes: 0,
    analyzerVersion: DEFAULT_ANALYZER_VERSION,
    autoAnalyzeOnUpload: true,
    validateMediaBeforePublish: false,
    analysisPollIntervalMs: 10,
    analysisLeaseMs: 5_000,
    analysisRetryBackoffMs: 25,
    analysisMaxAttempts: 3,
    analysisMaxConcurrent: 2,
    ...configOverrides,
  };
  const service = new ArtifactPipelineService(
    persistence,
    analyzer,
    config,
    fixtures.suiteManifest,
    async () => {},
  );
  if (startBackground) service.startBackgroundWork();
  return {
    fixtures,
    persistence,
    analyzer,
    service,
    config,
    tempRoot,
    async close() {
      await rm(tempRoot, { recursive: true, force: true });
    },
  };
}

async function createRunDirect(service, fixtures, overrides = {}) {
  const body = buildRunBody(fixtures, overrides);
  return {
    body,
    ...(await service.createRun(body)),
  };
}

async function waitForBundleAnalysisState(service, benchmarkRunId, predicate, description) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const bundle = await service.getBundle(benchmarkRunId, 'ENCODED');
    if (bundle && predicate(bundle)) {
      return bundle;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function assertNoStagedUploads(tempRoot) {
  const stagingRoot = path.join(tempRoot, '.staging');
  const entries = await readdir(stagingRoot).catch((error) => {
    if (error?.code === 'ENOENT') return [];
    throw error;
  });
  assert.deepEqual(entries, []);
}

test('run creation validates and persists canonical energy domains and decode evidence', async (t) => {
  if (!CAN_BIND_LOOPBACK) return t.skip('loopback bind unavailable');
  const harness = await createHarness();
  t.after(() => harness.close());

  const created = await createRun(harness.baseUrl, harness.fixtures, {
    payloadHash: 'e'.repeat(64),
    energyDomains: [{
      domain: 'gpu-board',
      domainLabel: 'gpu-board:0',
      collector: 'nvml-total-energy',
      collectorVersion: 'pynvml',
      source: 'nvml-total-energy',
      counterUnit: 'millijoules',
      counterState: 'valid',
      startCounter: 10,
      endCounter: 1010,
    }],
    decodeBenchmark: {
      status: 'complete',
      decoderImplementation: 'ffmpeg-software-default',
      decoderVersion: 'n7.1',
      toolchainFingerprint: 'environment-fingerprint',
      executionMode: 'software',
      cacheDiscipline: 'documented',
      wallTimeMs: 2000,
      decodeFps: 120,
      sourceFps: 24,
      cpuTimeMs: 1500,
      notes: 'ffmpeg-software-decode-v1',
    },
  });

  assert.equal(created.response.status, 201);
  assert.equal(created.json.benchmarkRun.energyDomains[0].deltaJoules, 1);
  assert.equal(created.json.benchmarkRun.energyDomains[0].joulesPerFrame, 0.004166667);
  assert.equal(created.json.benchmarkRun.decodeBenchmark.status, 'complete');
  assert.equal(created.json.benchmarkRun.decodeBenchmark.realTimeMultiple, 5);
  const stored = [...harness.persistence.runs.values()][0].run;
  assert.ok(stored.clientQualityDebug);
  assert.ok(!('clientQualityDebug' in created.json.benchmarkRun));
  const publicResult = await requestJson(harness.baseUrl, '/v7/benchmark-runs/' + stored.id + '/artifacts/ENCODED');
  assert.equal(publicResult.status, 200);
  assert.ok(!('clientQualityDebug' in publicResult.json.benchmarkRun));
  assert.ok(!('storageKey' in publicResult.json.artifact));
  assert.deepEqual(stored.energyDomains, created.json.benchmarkRun.energyDomains);
  assert.deepEqual(stored.decodeBenchmark, created.json.benchmarkRun.decodeBenchmark);
});

test('run creation rejects mislabeled energy/decode evidence instead of storing arbitrary JSON', async (t) => {
  if (!CAN_BIND_LOOPBACK) return t.skip('loopback bind unavailable');
  const harness = await createHarness();
  t.after(() => harness.close());

  const rejected = await createRun(harness.baseUrl, harness.fixtures, {
    payloadHash: 'd'.repeat(64),
    energyDomains: [{
      domain: 'gpu-board',
      domainLabel: 'gpu-board:0',
      collector: 'nvml',
      counterUnit: 'watts',
      counterState: 'valid',
      startCounter: 1,
      endCounter: 2,
    }],
    decodeBenchmark: {
      status: 'complete',
      decodeFps: 120,
      sourceFps: 24,
    },
  });

  assert.equal(rejected.response.status, 400);
  assert.match(rejected.json.error, /Invalid telemetry evidence/);
  assert.equal(harness.persistence.runs.size, 0);
});

test('artifact upload stores client quality as debug only and returns authoritative server analysis', async (t) => {
  const harness = await createServiceHarness();
  t.after(() => harness.close());

  const uploadBytes = ARTIFACT_BYTES;
  const sha256 = ARTIFACT_SHA256;
  const run = await createRunDirect(harness.service, harness.fixtures, {
    payloadHash: '1'.repeat(64),
    clientQualityDebug: { vmafMean: 0.1, vmafP5: 0.05, source: 'client-debug' },
    sha256,
    byteSize: uploadBytes.length,
  });
  assert.equal(run.created, true);

  const authJson = await harness.service.authorizeUpload('127.0.0.1', run.bundle.run.id, 'ENCODED', {
    sha256,
    byteSize: uploadBytes.length,
    contentType: 'video/mp4',
  });
  assert.equal(authJson.uploadRequired, true);

  const queuedBundle = await harness.service.acceptUploadStream(
    '127.0.0.1',
    authJson.token,
    'video/mp4',
    String(uploadBytes.length),
    Readable.from([uploadBytes]),
  );
  assert.equal(queuedBundle.run.clientQualityDebug.vmafMean, 0.1);
  assert.equal(queuedBundle.qualityAnalyses[0].status, 'PENDING');
  const uploadBundle = await waitForBundleAnalysisState(
    harness.service,
    run.bundle.run.id,
    (value) => value.qualityAnalyses.length === 1 && value.qualityAnalyses[0].status === 'COMPLETE',
    'initial authoritative analysis completion',
  );
  assert.equal(uploadBundle.qualityAnalyses[0].vmafMean, 95.25);
  assert.equal(uploadBundle.qualityAnalyses[0].vmafP5, 90.25);
  assert.equal(uploadBundle.artifact.storageState, 'RETAINED');
  assert.equal(uploadBundle.run.status, 'ACCEPTED');
  assert.equal(harness.analyzer.calls.length, 1);
  assert.equal(harness.analyzer.calls[0].clientQualityDebug.vmafMean, 0.1);
});

test('artifact upload is incrementally streamed across multiple chunks', async (t) => {
  const harness = await createServiceHarness();
  t.after(() => harness.close());
  const run = await createRunDirect(harness.service, harness.fixtures, {
    payloadHash: '9'.repeat(64),
    sha256: ARTIFACT_SHA256,
    byteSize: ARTIFACT_BYTES.length,
  });
  const authorization = await harness.service.authorizeUpload('127.0.0.1', run.bundle.run.id, 'ENCODED', {
    sha256: ARTIFACT_SHA256,
    byteSize: ARTIFACT_BYTES.length,
    contentType: 'video/mp4',
  });
  const chunks = [ARTIFACT_BYTES.subarray(0, 2), ARTIFACT_BYTES.subarray(2, 7), ARTIFACT_BYTES.subarray(7)];
  const queued = await harness.service.acceptUploadStream(
    '127.0.0.1',
    authorization.token,
    'video/mp4',
    String(ARTIFACT_BYTES.length),
    Readable.from(chunks),
  );
  assert.equal(queued.artifact.storageState, 'UPLOADED');
  assert.equal(queued.qualityAnalyses[0].status, 'PENDING');
  await assertNoStagedUploads(harness.tempRoot);
});

test('truncated, hash-mismatched, and disconnected streams never publish retained evidence', async (t) => {
  for (const scenario of [
    {
      name: 'truncated',
      payloadHash: 'a'.repeat(63) + '1',
      stream: () => Readable.from([ARTIFACT_BYTES.subarray(0, ARTIFACT_BYTES.length - 1)]),
      pattern: /byte size does not match authorization/,
    },
    {
      name: 'hash mismatch',
      payloadHash: 'a'.repeat(63) + '2',
      stream: () => Readable.from([Buffer.from('artifact-datb')]),
      pattern: /sha256 does not match authorization/,
    },
    {
      name: 'disconnect',
      payloadHash: 'a'.repeat(63) + '3',
      stream: () => Readable.from((async function* disconnectedUpload() {
        yield ARTIFACT_BYTES.subarray(0, 4);
        throw new Error('client disconnected');
      })()),
      pattern: /client disconnected/,
    },
  ]) {
    const harness = await createServiceHarness();
    t.after(() => harness.close());
    const run = await createRunDirect(harness.service, harness.fixtures, {
      payloadHash: scenario.payloadHash,
      sha256: ARTIFACT_SHA256,
      byteSize: ARTIFACT_BYTES.length,
    });
    const authorization = await harness.service.authorizeUpload('127.0.0.1', run.bundle.run.id, 'ENCODED', {
      sha256: ARTIFACT_SHA256,
      byteSize: ARTIFACT_BYTES.length,
      contentType: 'video/mp4',
    });
    await assert.rejects(
      harness.service.acceptUploadStream(
        '127.0.0.1',
        authorization.token,
        'video/mp4',
        String(ARTIFACT_BYTES.length),
        scenario.stream(),
      ),
      scenario.pattern,
      scenario.name,
    );
    const failed = await harness.service.getBundle(run.bundle.run.id, 'ENCODED');
    assert.notEqual(failed.artifact.storageState, 'RETAINED', scenario.name);
    assert.equal(failed.qualityAnalyses.length, 0, scenario.name);
    await assertNoStagedUploads(harness.tempRoot);
  }
});

test('stream overflow stops consumption and leaves no staged or retained object', async (t) => {
  const harness = await createServiceHarness();
  t.after(() => harness.close());
  const run = await createRunDirect(harness.service, harness.fixtures, {
    payloadHash: 'b'.repeat(64),
    sha256: ARTIFACT_SHA256,
    byteSize: ARTIFACT_BYTES.length,
  });
  const authorization = await harness.service.authorizeUpload('127.0.0.1', run.bundle.run.id, 'ENCODED', {
    sha256: ARTIFACT_SHA256,
    byteSize: ARTIFACT_BYTES.length,
    contentType: 'video/mp4',
  });
  let producedChunks = 0;
  const source = Readable.from((async function* oversizedUpload() {
    for (const chunk of [Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(512), Buffer.alloc(512)]) {
      producedChunks += 1;
      yield chunk;
      await new Promise((resolve) => setImmediate(resolve));
    }
  })(), { highWaterMark: 1 });
  await assert.rejects(
    harness.service.acceptUploadStream('127.0.0.1', authorization.token, 'video/mp4', null, source),
    /byte size exceeds authorization/,
  );
  assert.ok(producedChunks < 4, 'overflow must abort before the complete request body is consumed');
  const failed = await harness.service.getBundle(run.bundle.run.id, 'ENCODED');
  assert.notEqual(failed.artifact.storageState, 'RETAINED');
  await assertNoStagedUploads(harness.tempRoot);
});

test('duplicate payloads and upload retries remain idempotent without duplicating analyses', async (t) => {
  const harness = await createServiceHarness();
  t.after(() => harness.close());

  const uploadBytes = ARTIFACT_BYTES;
  const sha256 = ARTIFACT_SHA256;
  const firstCreate = await createRunDirect(harness.service, harness.fixtures, {
    payloadHash: '2'.repeat(64),
    sha256,
    byteSize: uploadBytes.length,
  });
  const secondCreate = await createRunDirect(harness.service, harness.fixtures, {
    payloadHash: '2'.repeat(64),
    sha256,
    byteSize: uploadBytes.length,
  });
  assert.equal(secondCreate.created, false);
  assert.equal(secondCreate.bundle.run.id, firstCreate.bundle.run.id);

  const authJson = await harness.service.authorizeUpload('127.0.0.1', firstCreate.bundle.run.id, 'ENCODED', {
    sha256,
    byteSize: uploadBytes.length,
    contentType: 'video/mp4',
  });

  const firstUpload = await harness.service.acceptUploadStream(
    '127.0.0.1',
    authJson.token,
    'video/mp4',
    String(uploadBytes.length),
    Readable.from([uploadBytes]),
  );
  assert.equal(firstUpload.qualityAnalyses[0].status, 'PENDING');

  const retryUpload = await harness.service.acceptUploadStream(
    '127.0.0.1',
    authJson.token,
    'video/mp4',
    String(uploadBytes.length),
    Readable.from([uploadBytes]),
  );
  assert.ok(['PENDING', 'COMPLETE'].includes(retryUpload.qualityAnalyses[0].status));
  const completed = await waitForBundleAnalysisState(
    harness.service,
    firstCreate.bundle.run.id,
    (value) => value.qualityAnalyses.length === 1 && value.qualityAnalyses[0].status === 'COMPLETE',
    'deduplicated upload analysis completion',
  );
  assert.equal(completed.qualityAnalyses.length, 1);
  assert.equal(harness.analyzer.calls.length, 1);

  const deduplicatedRun = await createRunDirect(harness.service, harness.fixtures, {
    payloadHash: 'c'.repeat(64),
    sha256,
    byteSize: uploadBytes.length,
  });
  const deduplicatedAuthorization = await harness.service.authorizeUpload(
    '127.0.0.1',
    deduplicatedRun.bundle.run.id,
    'ENCODED',
    { sha256, byteSize: uploadBytes.length, contentType: 'video/mp4' },
  );
  assert.equal(deduplicatedAuthorization.uploadRequired, false);
  assert.equal(deduplicatedAuthorization.reason, 'deduplicated-by-sha256');
  assert.ok(!('storageKey' in deduplicatedAuthorization.artifact));
  assert.equal(deduplicatedAuthorization.artifact.sha256, completed.artifact.sha256);
});

test('upload authorization enforces expiry, type, size, overwrite, and rate-ish controls', async (t) => {
  const harness = await createServiceHarness({
    uploadTokenTtlMs: 1,
    authRateLimitMax: 2,
    uploadRateLimitMax: 5,
    maxArtifactBytes: 16,
  });
  t.after(() => harness.close());

  const run = await createRunDirect(harness.service, harness.fixtures, {
    payloadHash: '3'.repeat(64),
    sha256: ARTIFACT_SHA256,
    byteSize: ARTIFACT_BYTES.length,
  });

  await assert.rejects(
    harness.service.authorizeUpload('127.0.0.1', run.bundle.run.id, 'ENCODED', {
      sha256: ARTIFACT_SHA256,
      byteSize: 999,
      contentType: 'video/mp4',
    }),
    /maximum allowed size/,
  );

  const authJson = await harness.service.authorizeUpload('127.0.0.1', run.bundle.run.id, 'ENCODED', {
    sha256: ARTIFACT_SHA256,
    byteSize: ARTIFACT_BYTES.length,
    contentType: 'video/mp4',
  });

  await assert.rejects(
    harness.service.authorizeUpload('127.0.0.1', run.bundle.run.id, 'ENCODED', {
      sha256: ARTIFACT_SHA256,
      byteSize: ARTIFACT_BYTES.length,
      contentType: 'video/mp4',
    }),
    /rate limit/,
  );

  await new Promise((resolve) => setTimeout(resolve, 10));
  await assert.rejects(
    harness.service.acceptUploadStream('127.0.0.1', authJson.token, 'video/mp4', String(ARTIFACT_BYTES.length), Readable.from([ARTIFACT_BYTES])),
    /expired/,
  );

  const mismatchedTypeHarness = await createServiceHarness();
  t.after(() => mismatchedTypeHarness.close());
  const mismatchRun = await createRunDirect(mismatchedTypeHarness.service, mismatchedTypeHarness.fixtures, {
    payloadHash: '4'.repeat(64),
    sha256: ARTIFACT_SHA256,
    byteSize: ARTIFACT_BYTES.length,
  });
  const mismatchAuth = await mismatchedTypeHarness.service.authorizeUpload('127.0.0.1', mismatchRun.bundle.run.id, 'ENCODED', {
    sha256: ARTIFACT_SHA256,
    byteSize: ARTIFACT_BYTES.length,
    contentType: 'video/mp4',
  });
  await assert.rejects(
    mismatchedTypeHarness.service.acceptUploadStream(
      '127.0.0.1',
      mismatchAuth.token,
      'application/octet-stream',
      String(ARTIFACT_BYTES.length),
      Readable.from([ARTIFACT_BYTES]),
    ),
    /content type does not match authorization/,
  );
  await mismatchedTypeHarness.service.acceptUploadStream(
    '127.0.0.1',
    mismatchAuth.token,
    'video/mp4',
    String(ARTIFACT_BYTES.length),
    Readable.from([ARTIFACT_BYTES]),
  );
  await waitForBundleAnalysisState(
    mismatchedTypeHarness.service,
    mismatchRun.bundle.run.id,
    (value) => value.qualityAnalyses[0]?.status === 'COMPLETE',
    'successful upload analysis completion',
  );
  await assert.rejects(
    mismatchedTypeHarness.service.authorizeUpload('127.0.0.1', mismatchRun.bundle.run.id, 'ENCODED', {
      sha256: '5f5c8f55b6cd3726e1eb3ca0c5d90f4f5efc72187eab8fdf6e8f77fca7f56d89',
      byteSize: ARTIFACT_BYTES.length,
      contentType: 'video/mp4',
    }),
    /already bound/,
  );
});

test('transport truncation leaves immutable metadata pending for a valid retry', async (t) => {
  const harness = await createServiceHarness();
  t.after(() => harness.close());
  const run = await createRunDirect(harness.service, harness.fixtures, {
    payloadHash: '7'.repeat(64),
    sha256: ARTIFACT_SHA256,
    byteSize: ARTIFACT_BYTES.length,
  });
  const authorization = await harness.service.authorizeUpload('127.0.0.1', run.bundle.run.id, 'ENCODED', {
    sha256: ARTIFACT_SHA256,
    byteSize: ARTIFACT_BYTES.length,
    contentType: 'video/mp4',
  });
  await assert.rejects(
    harness.service.acceptUploadStream(
      '127.0.0.1',
      authorization.token,
      'video/mp4',
      String(ARTIFACT_BYTES.length),
      Readable.from([ARTIFACT_BYTES.subarray(1)]),
    ),
    /byte size does not match authorization/,
  );
  const bundle = await harness.service.getBundle(run.bundle.run.id, 'ENCODED');
  assert.equal(bundle.artifact.storageState, 'PENDING');
  assert.equal(bundle.run.status, 'PENDING');
  assert.match(bundle.artifact.stateReason, /size.*match/i);
});

test('retained artifacts reject caller-invented workers while installed-identity retries stay idempotent', async (t) => {
  const harness = await createServiceHarness();
  t.after(() => harness.close());

  const uploadBytes = ARTIFACT_BYTES;
  const sha256 = ARTIFACT_SHA256;
  const run = await createRunDirect(harness.service, harness.fixtures, {
    payloadHash: '6'.repeat(64),
    sha256,
    byteSize: uploadBytes.length,
  });
  const authJson = await harness.service.authorizeUpload('127.0.0.1', run.bundle.run.id, 'ENCODED', {
    sha256,
    byteSize: uploadBytes.length,
    contentType: 'video/mp4',
  });
  await harness.service.acceptUploadStream(
    '127.0.0.1',
    authJson.token,
    'video/mp4',
    String(uploadBytes.length),
    Readable.from([uploadBytes]),
  );
  await waitForBundleAnalysisState(
    harness.service,
    run.bundle.run.id,
    (value) => value.qualityAnalyses.length === 1 && value.qualityAnalyses[0].status === 'COMPLETE',
    'baseline analysis completion before reanalyze',
  );
  assert.equal(harness.analyzer.calls.length, 1);

  const idempotentBundle = await harness.service.queueAuthoritativeAnalysis(
    run.bundle.run.id,
    DEFAULT_ANALYZER_VERSION,
    PRIMARY_QUALITY_PLAN.metricModelId,
  );
  assert.equal(idempotentBundle.qualityAnalyses.length, 1);
  assert.equal(harness.analyzer.calls.length, 1);

  await assert.rejects(harness.service.queueAuthoritativeAnalysis(run.bundle.run.id, 'worker-v2', PRIMARY_QUALITY_PLAN.metricModelId), /installed server worker/);
  assert.equal(harness.analyzer.calls.length, 1);
});

test('analysis maxAttempts counts executions once and permits the configured third attempt', async (t) => {
  const analyzer = new FailTwiceAnalyzer();
  const harness = await createServiceHarness({ analysisMaxAttempts: 3, analysisRetryBackoffMs: 1 }, analyzer);
  t.after(() => harness.close());
  const run = await createRunDirect(harness.service, harness.fixtures, {
    payloadHash: '8'.repeat(64),
    sha256: ARTIFACT_SHA256,
    byteSize: ARTIFACT_BYTES.length,
  });
  const authorization = await harness.service.authorizeUpload('127.0.0.1', run.bundle.run.id, 'ENCODED', {
    sha256: ARTIFACT_SHA256,
    byteSize: ARTIFACT_BYTES.length,
    contentType: 'video/mp4',
  });
  await harness.service.acceptUploadStream(
    '127.0.0.1',
    authorization.token,
    'video/mp4',
    String(ARTIFACT_BYTES.length),
    Readable.from([ARTIFACT_BYTES]),
  );
  const completed = await waitForBundleAnalysisState(
    harness.service,
    run.bundle.run.id,
    (value) => value.qualityAnalyses[0]?.status === 'COMPLETE',
    'third authoritative analysis attempt',
  );
  assert.equal(analyzer.calls.length, 3);
  assert.equal(completed.qualityAnalyses[0].attemptCount, 3);
  assert.equal(completed.run.status, 'ACCEPTED');
});

test('startup reconciliation resumes durable pending authoritative analysis', async (t) => {
  const harness = await createServiceHarness({ autoAnalyzeOnUpload: false }, null, false);
  t.after(() => harness.close());
  const run = await createRunDirect(harness.service, harness.fixtures, {
    payloadHash: 'd'.repeat(64),
    sha256: ARTIFACT_SHA256,
    byteSize: ARTIFACT_BYTES.length,
  });
  const authorization = await harness.service.authorizeUpload('127.0.0.1', run.bundle.run.id, 'ENCODED', {
    sha256: ARTIFACT_SHA256,
    byteSize: ARTIFACT_BYTES.length,
    contentType: 'video/mp4',
  });
  const uploaded = await harness.service.acceptUploadStream(
    '127.0.0.1', authorization.token, 'video/mp4', String(ARTIFACT_BYTES.length), Readable.from([ARTIFACT_BYTES]),
  );
  await harness.persistence.ensureQualityAnalysisQueued({
    benchmarkRunId: uploaded.run.id,
    artifactId: uploaded.artifact.id,
    metricModelId: PRIMARY_QUALITY_PLAN.metricModelId,
    analysisWorkerVersion: 'worker-v1',
    maxAttempts: 3,
  });

  const restartedService = new ArtifactPipelineService(
    harness.persistence,
    harness.analyzer,
    harness.config,
    harness.fixtures.suiteManifest,
    async () => {},
  );
  restartedService.startBackgroundWork();
  const completed = await waitForBundleAnalysisState(
    restartedService,
    run.bundle.run.id,
    (value) => value.qualityAnalyses[0]?.status === 'COMPLETE',
    'reconciled authoritative analysis',
  );
  assert.equal(completed.artifact.storageState, 'RETAINED');
  assert.equal(harness.analyzer.calls.length, 1);
});

test('background stop aborts immediately and waits for the durable retry write', async t => {
  let analysisEntered, retryEntered, releaseRetry;
  const analysisReady = new Promise(resolve => { analysisEntered = resolve; });
  const retryReady = new Promise(resolve => { retryEntered = resolve; });
  const retryGate = new Promise(resolve => { releaseRetry = resolve; });
  let signal, launches = 0, retryPersisted = false;
  const analyzer = { async analyze() {
    launches++;
    signal = nativeProcessSignal.getStore();
    analysisEntered();
    await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('shutdown cancellation')), { once: true }));
  } };
  const harness = await createServiceHarness({ autoAnalyzeOnUpload: false }, analyzer, false);
  t.after(async () => { releaseRetry(); await harness.service.stopBackgroundWork(); await harness.close(); });
  const persistRetry = harness.persistence.markQualityAnalysisRetry.bind(harness.persistence);
  harness.persistence.markQualityAnalysisRetry = async input => {
    retryEntered(); await retryGate;
    const saved = await persistRetry(input);
    retryPersisted = true;
    return saved;
  };
  const run = await createRunDirect(harness.service, harness.fixtures);
  const authorization = await harness.service.authorizeUpload('127.0.0.1', run.bundle.run.id, 'ENCODED', {
    sha256: ARTIFACT_SHA256, byteSize: ARTIFACT_BYTES.length, contentType: 'video/mp4',
  });
  const uploaded = await harness.service.acceptUploadStream('127.0.0.1', authorization.token, 'video/mp4', String(ARTIFACT_BYTES.length), Readable.from([ARTIFACT_BYTES]));
  await harness.persistence.ensureQualityAnalysisQueued({ benchmarkRunId: uploaded.run.id, artifactId: uploaded.artifact.id,
    metricModelId: PRIMARY_QUALITY_PLAN.metricModelId, analysisWorkerVersion: 'worker-v1', maxAttempts: 3 });
  harness.service.startBackgroundWork();
  await analysisReady;
  let stopped = false;
  const stopping = harness.service.stopBackgroundWork().then(() => { stopped = true; });
  assert.equal(signal.aborted, true, 'stop must synchronously abort the running analysis');
  await retryReady;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped, false, 'shutdown must wait while persistence is still in flight');
  releaseRetry();
  await stopping;
  assert.equal(retryPersisted, true);
  harness.service.startBackgroundWork();
  assert.equal(launches, 1, 'a stopped coordinator must not restart');
});

test('authoritative worker concurrency is bounded by configuration', async (t) => {
  const analyzer = new ConcurrencyTrackingAnalyzer();
  const harness = await createServiceHarness(
    { autoAnalyzeOnUpload: false, analysisMaxConcurrent: 1 },
    analyzer,
    false,
  );
  t.after(() => harness.close());
  const runIds = [];
  for (let index = 0; index < 3; index += 1) {
    const run = await createRunDirect(harness.service, harness.fixtures, {
      payloadHash: `${index + 1}`.repeat(64),
      sha256: ARTIFACT_SHA256,
      byteSize: ARTIFACT_BYTES.length,
    });
    const authorization = await harness.service.authorizeUpload(`127.0.0.${index + 1}`, run.bundle.run.id, 'ENCODED', {
      sha256: ARTIFACT_SHA256,
      byteSize: ARTIFACT_BYTES.length,
      contentType: 'video/mp4',
    });
    const uploaded = authorization.uploadRequired
      ? await harness.service.acceptUploadStream(
        `127.0.0.${index + 1}`,
        authorization.token,
        'video/mp4',
        String(ARTIFACT_BYTES.length),
        Readable.from([ARTIFACT_BYTES]),
      )
      : await harness.service.getBundle(run.bundle.run.id, 'ENCODED');
    await harness.persistence.ensureQualityAnalysisQueued({
      benchmarkRunId: uploaded.run.id,
      artifactId: uploaded.artifact.id,
      metricModelId: PRIMARY_QUALITY_PLAN.metricModelId,
      analysisWorkerVersion: 'worker-v1',
      maxAttempts: 3,
    });
    runIds.push(run.bundle.run.id);
  }
  harness.service.startBackgroundWork();
  await Promise.all(runIds.map((runId) => waitForBundleAnalysisState(
    harness.service,
    runId,
    (value) => value.qualityAnalyses[0]?.status === 'COMPLETE',
    `bounded analysis for ${runId}`,
  )));
  assert.equal(analyzer.calls.length, 3);
  assert.equal(analyzer.maxActive, 1);
});

test('delayed durable claims plus simultaneous kicks still respect authoritative concurrency limits', async (t) => {
  let releaseClaims;
  const claimGate = new Promise((resolve) => {
    releaseClaims = resolve;
  });
  const analyzer = new ConcurrencyTrackingAnalyzer();
  const harness = await createServiceHarness(
    { autoAnalyzeOnUpload: false, analysisMaxConcurrent: 1, analysisPollIntervalMs: 60_000 },
    analyzer,
    false,
    {
      beforeClaim: async () => {
        await claimGate;
      },
    },
  );
  t.after(() => harness.close());

  const uploadedBundles = [];
  for (let index = 0; index < 3; index += 1) {
    const run = await createRunDirect(harness.service, harness.fixtures, {
      payloadHash: `${index + 4}`.repeat(64),
      sha256: ARTIFACT_SHA256,
      byteSize: ARTIFACT_BYTES.length,
    });
    const authorization = await harness.service.authorizeUpload(`127.0.1.${index + 1}`, run.bundle.run.id, 'ENCODED', {
      sha256: ARTIFACT_SHA256,
      byteSize: ARTIFACT_BYTES.length,
      contentType: 'video/mp4',
    });
    const uploaded = authorization.uploadRequired
      ? await harness.service.acceptUploadStream(
        `127.0.1.${index + 1}`,
        authorization.token,
        'video/mp4',
        String(ARTIFACT_BYTES.length),
        Readable.from([ARTIFACT_BYTES]),
      )
      : await harness.service.getBundle(run.bundle.run.id, 'ENCODED');
    uploadedBundles.push(uploaded);
  }

  harness.service.startBackgroundWork();
  await Promise.all(uploadedBundles.map((bundle) => harness.service.queueAuthoritativeAnalysis(bundle, undefined, undefined)));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(harness.persistence.maxConcurrentClaimCalls, 1);

  releaseClaims();
  await Promise.all(uploadedBundles.map((bundle) => waitForBundleAnalysisState(
    harness.service,
    bundle.run.id,
    (value) => value.qualityAnalyses[0]?.status === 'COMPLETE',
    `bounded delayed-claim analysis for ${bundle.run.id}`,
  )));

  assert.equal(analyzer.calls.length, 3);
  assert.equal(analyzer.maxActive, 1);
});

test('exhausted authoritative analysis failures remain observable and retry-counted', async (t) => {
  const analyzer = new AlwaysFailAnalyzer();
  const harness = await createServiceHarness(
    { analysisMaxAttempts: 2, analysisRetryBackoffMs: 1 },
    analyzer,
  );
  t.after(() => harness.close());
  const run = await createRunDirect(harness.service, harness.fixtures, {
    payloadHash: 'e'.repeat(64),
    sha256: ARTIFACT_SHA256,
    byteSize: ARTIFACT_BYTES.length,
  });
  const authorization = await harness.service.authorizeUpload('127.0.0.1', run.bundle.run.id, 'ENCODED', {
    sha256: ARTIFACT_SHA256,
    byteSize: ARTIFACT_BYTES.length,
    contentType: 'video/mp4',
  });
  await harness.service.acceptUploadStream(
    '127.0.0.1', authorization.token, 'video/mp4', String(ARTIFACT_BYTES.length), Readable.from([ARTIFACT_BYTES]),
  );
  const failed = await waitForBundleAnalysisState(
    harness.service,
    run.bundle.run.id,
    (value) => value.qualityAnalyses[0]?.status === 'FAILED',
    'exhausted authoritative analysis',
  );
  assert.equal(failed.qualityAnalyses[0].attemptCount, 2);
  assert.match(failed.qualityAnalyses[0].lastError, /analyzer is unavailable/);
  assert.equal(failed.run.status, 'INVALID');
  assert.equal(analyzer.calls.length, 2);
});

test('semantic bootstrap rejects non-canonical protocol drift and minimum-client incompatibility', async (t) => {
  if (!CAN_BIND_LOOPBACK) {
    t.skip('Loopback listen is unavailable in this runtime');
    return;
  }

  const harness = await createHarness();
  t.after(async () => {
    await harness.close();
  });

  const protocolDrift = await createRun(harness.baseUrl, harness.fixtures, {
    payloadHash: '7'.repeat(64),
  });
  assert.equal(protocolDrift.response.status, 201);

  const driftResponse = await fetch(`${harness.baseUrl}/v7/benchmark-runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ...protocolDrift.body,
      payloadHash: '8'.repeat(64),
      benchmarkProtocol: {
        ...protocolDrift.body.benchmarkProtocol,
        protocolVersion: 'EDB-2099.9',
      },
    }),
  });
  assert.equal(driftResponse.status, 409);

  const versionResponse = await fetch(`${harness.baseUrl}/v7/benchmark-runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify((() => {
      const downgradedEnvironment = buildEnvironmentFingerprint({
        ...protocolDrift.body.environment.identity,
        clientVersion: 'client/0.1.0',
      });
      return {
        ...protocolDrift.body,
        payloadHash: '9'.repeat(64),
        environment: {
          fingerprint: downgradedEnvironment.fingerprint,
          canonicalJson: JSON.parse(downgradedEnvironment.canonicalJson),
          identity: {
            ...protocolDrift.body.environment.identity,
            clientVersion: 'client/0.1.0',
          },
        },
      };
    })()),
  });
  assert.equal(versionResponse.status, 409);
});

test('default derived recompute callback leaves historical results untouched without explicit active context', async () => {
  const calls = [];
  const client = {
    benchmarkRun: {
      async findUnique() {
        return {
          id: 'run-1',
          benchmarkProtocolId: 'proto-1',
          testClipId: 'clip-1',
          workloadId: 'sports-action-960x540-24p',
          recipeId: 'recipe-1',
          environmentId: 'env-1',
          benchmarkProtocol: {
            protocolVersion: 'EDB-2026.1',
            sourceSuiteVersion: SUITE_MANIFEST.suiteVersion,
          },
          testClip: {},
          recipe: { fingerprint: 'recipe-fingerprint' },
          environment: { fingerprint: 'environment-fingerprint' },
        };
      },
    },
    scoreContext: {
      async findFirst() {
        return null;
      },
      async findMany() {
        return [{
          id: 'score-1',
          benchmarkProtocolId: 'proto-1',
          workloadId: 'sports-action-960x540-24p',
          qualityModelId: 'vmaf-v1-sdr-sd',
          formulaVersion: '7.0',
          contextVersion: 'ctx-v1',
          workloadReferenceBitrateBps: 4_000_000,
          transformConstants: {
            qualityExponent: 2.4,
            speedCurveRate: 1.2,
            speedSaturationRealtime: 4,
          },
        }];
      },
      async findFirst() {
        return null;
      },
    },
    qualityAnalysis: {
      async findMany() {
        return [{
          id: 'analysis-1',
          artifact: {storageState: 'RETAINED'},
          evidenceReviews: [],
          benchmarkRunId: 'run-1',
          status: 'COMPLETE',
          analysisWorkerVersion: 'authoritative-analysis/v1',
          updatedAt: new Date(),
          videoBitrateBps: 4_000_000,
          fileSizeBytes: 1_000_000,
          vmafMean: 95,
          vmafP5: 90,
          benchmarkRun: {
            status: 'ACCEPTED',
            encodeFps: 120,
            sourceFps: 24,
            repetitionGroupId: 'rep-1',
            environmentId: 'env-1',
          },
        }];
      },
    },
    derivedResult: {
      async upsert(args) {
        calls.push(['upsert', args]);
        return { id: 'derived-1' };
      },
    },
    derivedResultMember: {
      async deleteMany(args) {
        calls.push(['deleteMany', args]);
      },
      async createMany(args) {
        calls.push(['createMany', args]);
      },
    },
    async $executeRawUnsafe() { return 0; },
    async $transaction(fn) {
      return fn(this);
    },
  };

  const callback = createDefaultDerivedRecomputeCallback(client);
  await callback({
    benchmarkRunId: 'run-1',
    artifactId: 'artifact-1',
    metricModelId: 'vmaf-v1-sdr-sd',
    analysisWorkerVersion: 'worker-v1',
  });

  assert.deepEqual(calls, []);
});

test('operator requeue returns a defect-rejected run to PENDING preserving immutable identity', async (t) => {
  if (!CAN_BIND_LOOPBACK) return t.skip('loopback bind unavailable');
  const previousToken = process.env.V7_OPERATOR_TOKEN;
  const previousId = process.env.V7_OPERATOR_ID;
  process.env.V7_OPERATOR_TOKEN = 'operator-test-token';
  process.env.V7_OPERATOR_ID = 'release-operator';
  t.after(() => {
    if (previousToken === undefined) delete process.env.V7_OPERATOR_TOKEN; else process.env.V7_OPERATOR_TOKEN = previousToken;
    if (previousId === undefined) delete process.env.V7_OPERATOR_ID; else process.env.V7_OPERATOR_ID = previousId;
  });
  const harness = await createHarness();
  t.after(() => harness.close());
  const created = await createRun(harness.baseUrl, harness.fixtures, { payloadHash: 'e'.repeat(64) });
  assert.equal(created.response.status, 201);
  const runId = created.json.benchmarkRun.id;
  const artifactId = created.json.artifact.id;
  const rejectedBundle = await harness.persistence.markArtifactState({
    artifactId, storageState: 'REJECTED', stateReason: 'failed-media-contract-validation',
    stateDetails: { phase: 'media-contract', failedAt: 'fixture' },
  });
  assert.equal(rejectedBundle.run.status, 'REJECTED');

  const requeuePath = `/v7/benchmark-runs/${runId}/artifacts/ENCODED/operator-requeue`;
  const auth = { authorization: 'Bearer operator-test-token', 'content-type': 'application/json' };
  const post = (path, body, headers) => requestJson(harness.baseUrl, path, {
    method: 'POST',
    headers: { ...(headers ?? {}), 'content-length': String(Buffer.byteLength(body)) },
    body,
  });

  assert.equal((await post(requeuePath, JSON.stringify({ reason: 'defect repaired, requeue please' }))).status, 401);
  assert.equal((await post(`/v7/benchmark-runs/${runId}/artifacts/METADATA/operator-requeue`, JSON.stringify({ reason: 'defect repaired, requeue please' }), auth)).status, 400);
  assert.equal((await post(requeuePath, JSON.stringify({ reason: 'nope' }), auth)).status, 400);

  const requeued = await post(requeuePath, JSON.stringify({ reason: 'server-side media validation defect repaired; requeued for validated reupload' }), auth);
  assert.equal(requeued.status, 202);
  assert.equal(requeued.json.artifact.storageState, 'PENDING');
  assert.equal(requeued.json.artifact.stateReason, 'OPERATOR_REQUEUED');
  assert.equal(requeued.json.benchmarkRun.status, 'PENDING');
  assert.equal(requeued.json.benchmarkRun.statusReason, 'Encoded artifact requeued by operator for validated reupload');

  const stored = await harness.persistence.getRunArtifact(runId, 'ENCODED');
  assert.deepEqual(stored.artifact.stateDetails.operatorRequeue.priorStateReason, 'failed-media-contract-validation');
  assert.deepEqual(stored.artifact.stateDetails.operatorRequeue.priorStateDetails, { phase: 'media-contract', failedAt: 'fixture' });
  assert.equal(stored.artifact.sha256, created.json.artifact.sha256);
  assert.equal(stored.artifact.byteSize, created.json.artifact.byteSize);

  assert.equal((await post(requeuePath, JSON.stringify({ reason: 'second attempt must be refused' }), auth)).status, 409);

  // A re-authorized upload must be issued for the requeued artifact; frozen-REJECTED
  // previously short-circuited with uploadRequired:false for the identical payload.
  const authorization = await post(`/v7/benchmark-runs/${runId}/artifacts/ENCODED/upload-authorizations`, JSON.stringify({
    sha256: created.json.artifact.sha256, byteSize: created.json.artifact.byteSize,
  }), { 'content-type': 'application/json' });
  assert.equal(authorization.status, 200, JSON.stringify(authorization.json));
  assert.equal(authorization.json.uploadRequired, true);

  // Audit survival: completing the requeued upload must not erase the operatorRequeue block.
  await harness.persistence.markArtifactUploaded({
    artifactId: stored.artifact.id,
    sha256: stored.artifact.sha256,
    byteSize: stored.artifact.byteSize,
    mediaContainer: stored.artifact.mediaContainer,
    storageProvider: 'localfs',
    storageBucket: null,
    storageKey: 'shard/requeued-completion',
    storageUrl: '/isolated/requeued-completion',
    stateDetails: { uploadedAt: 'fixture-completion', contentType: 'video/mp4', deduplicated: false },
  });
  const completed = await harness.persistence.getRunArtifact(runId, 'ENCODED');
  assert.equal(completed.artifact.storageState, 'UPLOADED');
  assert.equal(completed.artifact.stateDetails.operatorRequeue.priorStateReason, 'failed-media-contract-validation');
  assert.equal(completed.artifact.stateDetails.operatorRequeue.reason, 'server-side media validation defect repaired; requeued for validated reupload');
  assert.equal(completed.artifact.stateDetails.contentType, 'video/mp4');
  assert.equal(completed.artifact.stateDetails.deduplicated, false);

  // A later re-rejection must not erase the operator audit either: the lifecycle
  // transition merges, so the fresh rejection phase and operatorRequeue coexist.
  await harness.persistence.markArtifactState({
    artifactId: stored.artifact.id, storageState: 'REJECTED', stateReason: 'media contract failed again',
    stateDetails: { failedAt: 'fixture-second', phase: 'upload', quarantineKey: '.quarantine/second' },
  });
  const reRejected = await harness.persistence.getRunArtifact(runId, 'ENCODED');
  assert.equal(reRejected.artifact.stateDetails.quarantineKey, '.quarantine/second');
  assert.equal(reRejected.artifact.stateDetails.operatorRequeue.reason, 'server-side media validation defect repaired; requeued for validated reupload');
  assert.equal(reRejected.artifact.stateDetails.uploadedAt, 'fixture-completion');
});

test('F4: create and upload-not-required responses bind payload and artifact identity', async (t) => {
  // The client may only retire evidence when the response proves the binding
  // between the immutable runCreate payloadHash and the server's run/artifact
  // identities. These minimum immutable response fields are contract; they
  // are asserted on the actual HTTP bodies, not internal helpers.
  const harness = await createHarness({ autoAnalyzeOnUpload: false });
  t.after(() => harness.close());
  const created = await createRun(harness.baseUrl, harness.fixtures, { payloadHash: 'f'.repeat(64) });
  assert.equal(created.response.status, 201);
  assert.ok(created.json.benchmarkRun.id.startsWith('run-'));
  assert.equal(created.json.benchmarkRun.payloadHash, 'f'.repeat(64));
  assert.equal(created.json.artifact.benchmarkRunId, created.json.benchmarkRun.id);
  assert.ok(created.json.artifact.id.startsWith('artifact-'));

  const runId = created.json.benchmarkRun.id;
  const stored = await harness.persistence.getRunArtifact(runId, 'ENCODED');
  await harness.persistence.markArtifactUploaded({
    artifactId: stored.artifact.id,
    sha256: ARTIFACT_SHA256,
    byteSize: ARTIFACT_BYTES.length,
    mediaContainer: 'mp4',
    storageProvider: 'localfs',
    storageBucket: null,
    storageKey: 'objects/f4-contract',
    storageUrl: null,
    stateDetails: {},
  });
  const authorization = await requestJson(harness.baseUrl, `/v7/benchmark-runs/${runId}/artifacts/ENCODED/upload-authorizations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sha256: ARTIFACT_SHA256, byteSize: ARTIFACT_BYTES.length, contentType: 'video/mp4' }),
  });
  assert.equal(authorization.status, 200, JSON.stringify(authorization.json));
  assert.equal(authorization.json.uploadRequired, false);
  assert.equal(authorization.json.reason, 'artifact-already-bound');
  assert.equal(authorization.json.benchmarkRun.payloadHash, 'f'.repeat(64));
  assert.equal(authorization.json.artifact.benchmarkRunId, runId);
  assert.equal(authorization.json.artifact.id, stored.artifact.id);

  // F4 reconciliation contract: the metadata-only analysis-status body must
  // carry the minimal immutable payload/artifact identity so a client can
  // prove the server still retains THIS artifact for THIS payloadHash
  // without re-uploading bytes.
  const status = await requestJson(harness.baseUrl, `/v7/benchmark-runs/${runId}/artifacts/ENCODED/analysis-status`);
  assert.equal(status.status, 200, JSON.stringify(status.json));
  assert.equal(status.json.artifactId, stored.artifact.id);
  assert.equal(status.json.benchmarkRunId, runId);
  assert.equal(status.json.artifactStorageState, 'UPLOADED');
  assert.equal(status.json.payloadHash, 'f'.repeat(64));
  assert.equal(status.json.artifactSha256, ARTIFACT_SHA256);
  assert.equal(status.json.artifactByteSize, ARTIFACT_BYTES.length);
  assert.ok(Array.isArray(status.json.analyses));

  // Unknown runs stay an honest 404 (never a fabricated acknowledgment).
  const missing = await requestJson(harness.baseUrl, '/v7/benchmark-runs/run-does-not-exist/artifacts/ENCODED/analysis-status');
  assert.equal(missing.status, 404);
});
