import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { buildPublicCorpusRows, buildPublicCorpusWhere, sortPublicCorpusRows, buildPublicCorpusOrderBy } from '../dist/v7/corpus.js';
import { buildPublicCorpusPageSql, isPublicCorpusBusyError, loadPublicCorpusPage, publicCorpusReadiness, refreshPublicCorpusGroups } from '../dist/v7/corpusQuery.js';
import { measurementGroupStateHashSql, measurementGroupScopeForDerived } from '../dist/v7/measurementGroup.js';
import { assertIsolatedCorpusDatabase, seedCorpusFixture, removeCorpusFixture, readSettledCorpus } from './fixtures/corpus-postgres.mjs';

test('bounded query exhaustion reports recoverable capacity only', () => {
  assert.equal(isPublicCorpusBusyError({ code: 'P2010', meta: { code: '57014' } }), true);
  assert.equal(isPublicCorpusBusyError({ code: 'P2024' }), true);
  assert.equal(isPublicCorpusBusyError({ code: 'P2010', meta: { code: '42P01' } }), false);
});

const url = process.env.CORPUS_TEST_DATABASE_URL;
test('PostgreSQL corpus matches complete-history reference, bounds pages, and follows review/reanalysis', { skip: !url }, async () => {
  assertIsolatedCorpusDatabase(url);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const prefix = `corpus-test-${randomUUID()}`;
  const readPage = (...args) => readSettledCorpus(() => loadPublicCorpusPage(...args));
  try {
    const fixture = await seedCorpusFixture(db, prefix);
    const queries = [{}, { encoderType: 'hardware' }, { encoderType: 'software' }, { preset: 'slow' },
      { search: 'libx264' }, { cpu: '100%_literal' }, { cpu: 'CPU%' }, { gpu: 'not present' }, { search: "' OR 1=1 --" }];
    for (const query of queries) {
      const runs = await db.benchmarkRun.findMany({ where: { AND: [buildPublicCorpusWhere(query), { id: { startsWith: fixture.prefix } }] },
        include: { benchmarkProtocol: true, recipe: true, environment: true, artifacts: true, qualityAnalyses: true } });
      const reference = buildPublicCorpusRows({ runs, publicReferenceContextVersions: new Set() });
      for (const sort of ['fps', 'vmaf', 'fileSizeBytes', 'videoBitrateBps', 'samples', 'cpuModel', 'gpuModel', 'codec', 'preset', 'createdAt']) {
        for (const dir of ['asc', 'desc']) {
          const expected = sortPublicCorpusRows(reference, buildPublicCorpusOrderBy(sort, dir));
          const actual = await readPage(db, { ...query, gpu: query.gpu ?? fixture.environment.gpuModel, sort, dir, search: query.search ?? fixture.prefix }, { take: 2, skip: 1, publicReferenceContextVersions: new Set() });
          assert.equal(actual.totalCount, expected.length, JSON.stringify({ query, sort, dir }));
          assert.deepEqual(actual.rows, expected.slice(1, 3), JSON.stringify({ query, sort, dir }));
        }
      }
    }
    const all = await readPage(db, { search: fixture.prefix }, { take: 100, publicReferenceContextVersions: new Set() });
    const detail = await readPage(db, {}, { take: 1, id: all.rows[0].id, publicReferenceContextVersions: new Set() });
    assert.deepEqual(detail.rows, [all.rows[0]]);
    assert.deepEqual((await readPage(db, { search: fixture.prefix }, { take: 5, skip: 100, publicReferenceContextVersions: new Set() })), { rows: [], totalCount: 4 });
    // A public score may be shown only for the current exact accepted member set.
    const context = await db.scoreContext.create({ data: {
      id: `${fixture.prefix}-context`, benchmarkProtocolId: fixture.protocol.id, formulaVersion: '7.0', contextVersion: `${fixture.prefix}-production`,
      workloadId: fixture.prefix, qualityModelId: 'fixture-model', workloadReferenceBitrateBps: 1000, transformConstants: {},
    } });
    const accepted = await db.benchmarkRun.findMany({ where: { benchmarkProtocolId: fixture.protocol.id, recipeId: fixture.recipes[1].id, status: 'ACCEPTED' }, include: { qualityAnalyses: true } });
    const derived = await db.derivedResult.create({ data: {
      id: `${fixture.prefix}-derived`, kind: 'WORKLOAD', scopeKey: fixture.prefix, benchmarkProtocolId: fixture.protocol.id,
      workloadId: fixture.prefix, recipeId: fixture.recipes[1].id, environmentId: fixture.environment.id, scoreContextId: context.id,
      aggregatorVersion: 'fixture-policy', acceptedRunCount: accepted.length, repetitionCount: accepted.length,
      plTotal: 75, evidenceTier: 'HIGH', evidenceSummary: { eligibleForDefaultRecommendation: true }, confidenceIntervals: {}, dispersion: {}, recomputationSpec: {},
      members: { create: accepted.map(run => ({ benchmarkRunId: run.id, qualityAnalysisId: run.qualityAnalyses[0].id })) },
    } });
    const scoredId = `${fixture.protocol.id}::${fixture.prefix}::${fixture.recipes[1].id}::${fixture.environment.id}::fixture-model`;
    const readScore = async () => (await readPage(db, {}, { take: 1, id: scoredId, publicReferenceContextVersions: new Set([context.contextVersion]) })).rows[0];
    assert.equal((await readScore()).pl.total, 75);
    assert.equal((await readScore()).status.evidenceTier, 'HIGH');
    await db.derivedResult.update({ where: { id: derived.id }, data: { invalidatedAt: new Date(), invalidationReason: 'isolated regression' } });
    assert.equal((await readScore()).pl.total, null);
    await db.derivedResult.update({ where: { id: derived.id }, data: { invalidatedAt: null } });
    await db.qualityAnalysis.update({ where: { id: accepted[0].qualityAnalyses[0].id }, data: { status: 'PENDING' } });
    assert.equal((await readScore()).pl.total, null, 'stale selected analysis cannot preserve an old public score');

    const beforeConcurrentChange = await readScore();
    let changedDuringHydration = false;
    const concurrentClient = db.$extends({ query: { benchmarkRun: { async findMany({ args, query }) {
      if (!changedDuringHydration) {
        changedDuringHydration = true;
        await db.benchmarkRun.update({ where: { id: accepted[1].id }, data: { status: 'REJECTED' } });
      }
      return query(args);
    } } } });
    const during = await readPage(concurrentClient, {}, { take: 1, id: scoredId, publicReferenceContextVersions: new Set([context.contextVersion]) });
    assert.equal(changedDuringHydration, true);
    assert.deepEqual(during.rows, [beforeConcurrentChange], 'page and hydration must share the pre-change snapshot');
    assert.equal((await readScore()).sampleCounts.accepted, beforeConcurrentChange.sampleCounts.accepted - 1);

    const target = await db.qualityAnalysis.findUniqueOrThrow({ where: { id: `${fixture.prefix}-analysis-3` }, include: { artifact: true } });
    const review = decision => db.evidenceReview.create({ data: {
      analysisId: target.id, benchmarkRunId: target.benchmarkRunId, artifactId: target.artifact.id,
      artifactSha256: target.artifact.sha256, metricModelId: target.metricModelId, analysisWorkerVersion: target.analysisWorkerVersion,
      reviewerId: 'isolated-test-reviewer', rationale: 'Automated lifecycle fixture; not human approval', evidenceLinks: [], decision,
    } });
    const rowId = `${fixture.protocol.id}::${fixture.prefix}::${fixture.recipes[3].id}::${fixture.environment.id}::fixture-model`;
    const read = async () => (await readPage(db, {}, { take: 1, id: rowId, publicReferenceContextVersions: new Set() })).rows[0];
    assert.equal((await read()).sampleCounts.accepted, 0);
    await review('EXPECTED');
    assert.equal((await read()).sampleCounts.accepted, 1);
    assert.equal((await read()).fps, 31);
    await review('INVESTIGATE');
    assert.equal((await read()).sampleCounts.suspect, 4);
    await review('REVOKE');
    assert.equal((await read()).sampleCounts.suspect, 5);
    await review('REJECT');
    assert.equal((await read()).sampleCounts.suspect, 4);
    await review('REVOKE');
    assert.equal((await read()).sampleCounts.suspect, 5);
    await db.$transaction(async tx => {
      await tx.qualityAnalysis.update({ where: { id: target.id }, data: { status: 'PENDING' } });
      assert.equal((await publicCorpusReadiness(tx)).ready, false, 'source mutation durably queues its exact identity before any other worker can consume it');
    });
    const restarted = new PrismaClient({ datasources: { db: { url } } });
    try {
      const recovered = await readPage(restarted, {}, { take: 1, id: rowId, publicReferenceContextVersions: new Set() });
      assert.equal(recovered.rows[0].sampleCounts.suspect, 4);
      assert.equal((await publicCorpusReadiness(restarted)).ready, true);
    } finally { await restarted.$disconnect(); }

    assert.equal((await read()).sampleCounts.suspect, 4);
    await db.qualityAnalysis.update({ where: { id: target.id }, data: { status: 'SUSPECT' } });
    const newer = await db.qualityAnalysis.create({ data: {
      benchmarkRunId: target.benchmarkRunId, artifactId: target.artifact.id, status: 'PENDING',
      metricModelId: target.metricModelId, analysisWorkerVersion: 'authoritative-analysis/corpus-test-next', analysisProvenance: {},
    } });
    await review('EXPECTED');
    assert.equal((await read()).sampleCounts.suspect, 4, 'newer pending worker must shadow older expected review');
    assert.equal((await read()).sampleCounts.accepted, 0);
    await db.qualityAnalysis.update({ where: { id: newer.id }, data: { status: 'SUSPECT' } });
    assert.equal((await read()).sampleCounts.suspect, 5);
    assert.equal((await read()).sampleCounts.accepted, 0, 'new analysis must not inherit old exact-analysis review');
  } finally {
    await removeCorpusFixture(db, prefix);
    await db.$disconnect();
  }
});

test('public page hashes equal individual v3 hashes for overlapping/empty groups, floats, NULL metrics and new reviews', { skip: !url }, async () => {
  assertIsolatedCorpusDatabase(url);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const prefix = `corpus-test-batch-${randomUUID()}`;
  try {
    const fixture = await seedCorpusFixture(db, prefix);
    const context = await db.scoreContext.create({ data: { benchmarkProtocolId: fixture.protocol.id,
      formulaVersion: '7.0', contextVersion: prefix, workloadId: prefix, qualityModelId: 'fixture-model', workloadReferenceBitrateBps: 1000, transformConstants: {} } });
    const derived = [];
    const selectedRuns = [];
    for (const recipe of fixture.recipes.slice(0, 3)) {
      const runs = await db.benchmarkRun.findMany({ where: { benchmarkProtocolId: fixture.protocol.id, recipeId: recipe.id, status: 'ACCEPTED' }, include: { qualityAnalyses: true } });
      selectedRuns.push(...runs);
      const result = await db.derivedResult.create({ data: { kind: 'WORKLOAD', scopeKey: prefix,
        benchmarkProtocolId: fixture.protocol.id, workloadId: prefix, recipeId: recipe.id, environmentId: fixture.environment.id, scoreContextId: context.id,
        aggregatorVersion: 'SYNTHETIC hash equivalence only', acceptedRunCount: runs.length, repetitionCount: runs.length, plTotal: 75,
        centerEncodeFps: [10000, 1, 500][derived.length],
        evidenceSummary: { measurementGroupSnapshot: { version: 'measurement-group-state/v3' } }, confidenceIntervals: {}, dispersion: {}, recomputationSpec: {},
        members: { create: runs.map(run => ({ benchmarkRunId: run.id, qualityAnalysisId: run.qualityAnalyses[0].id })) } } });
      derived.push(result);
      if (derived.length < 3) await db.$executeRaw(Prisma.sql`INSERT INTO "DerivedResultGroupDependency" ("derivedResultId","physicalSourceId","campaignId","repetitionGroupId")
        SELECT DISTINCT ${result.id}, "physicalSourceId","campaignId","repetitionGroupId" FROM "BenchmarkRun"
        WHERE id = ANY(${runs.map(run => run.id)}::text[]) AND "physicalSourceId" IS NOT NULL`);
    }
    const target = selectedRuns[0];
    await db.benchmarkRun.create({ data: { benchmarkProtocolId: fixture.protocol.id, testClipId: target.testClipId, workloadId: prefix,
      recipeId: target.recipeId, environmentId: target.environmentId, payloadHash: `${prefix}-missing-analysis`,
      physicalSourceId: target.physicalSourceId, campaignId: target.campaignId, repetitionGroupId: target.repetitionGroupId, status: 'PENDING' } });
    await db.$executeRaw(Prisma.sql`INSERT INTO "DerivedResultGroupDependency" ("derivedResultId","physicalSourceId","campaignId","repetitionGroupId")
      VALUES (${derived[1].id},${target.physicalSourceId},${target.campaignId},${target.repetitionGroupId}) ON CONFLICT DO NOTHING`);
    async function checkHashes() {
      // This synthetic legacy protocol isolates digest
      // equivalence without claiming synthetic measurements qualify for PL.
      await db.derivedResult.updateMany({ where: { scoreContextId: context.id }, data: { invalidatedAt: null } });
      await db.$executeRaw(Prisma.sql`UPDATE "DerivedResultGroupDependency" SET "invalidatedAt" = NULL WHERE "derivedResultId" = ANY(${derived.map(row => row.id)}::text[])`);
      while (await refreshPublicCorpusGroups(db)) {}
      const [page] = await db.$queryRaw(buildPublicCorpusPageSql({ search: prefix, sort: 'fps' }, 100, 0, [prefix]));
      assert.equal(page.groups[0].derivedId, derived[0].id, 'stored scored centers determine ordering before page selection');
      const hashes = new Map();
      for (const result of derived) {
        const group = page.groups.find(row => row.derivedId === result.id);
        assert.ok(group, 'all synthetic score targets remain visible to the raw certificate query');
        const [individual] = await db.$queryRaw(Prisma.sql`SELECT ${measurementGroupStateHashSql(measurementGroupScopeForDerived(Prisma.sql`${result.id}`))} AS hash`);
        assert.equal(group.groupStateHash, individual.hash, 'public verification must preserve exact ID ordering and every sibling value');
        hashes.set(result.id, individual.hash);
      }
      return hashes;
    }
    const baseline = await checkHashes();
    await db.benchmarkRun.update({ where: { id: target.id }, data: { encodeWallTimeMs: 1473.9108999999999,
      preRunEnvironmentCheck: { nested: { value: 0.00000001, missing: null, text: 'line\nUnicode café' } } } });
    await db.qualityAnalysis.update({ where: { id: target.qualityAnalyses[0].id }, data: { vmafMean: null, vmafP5: 0.00000001 } });
    const changed = await checkHashes();
    assert.notEqual(changed.get(derived[0].id), baseline.get(derived[0].id));
    assert.notEqual(changed.get(derived[1].id), baseline.get(derived[1].id), 'shared source mutation must affect both result digests');
    const analysis = await db.qualityAnalysis.findUniqueOrThrow({ where: { id: target.qualityAnalyses[0].id }, include: { artifact: true } });
    await db.evidenceReview.create({ data: { analysisId: analysis.id, benchmarkRunId: target.id, artifactId: analysis.artifact.id,
      artifactSha256: analysis.artifact.sha256, metricModelId: analysis.metricModelId, analysisWorkerVersion: analysis.analysisWorkerVersion,
      reviewerId: 'SYNTHETIC hash regression', rationale: 'Synthetic row digest verification, not human calibration approval', evidenceLinks: [], decision: 'REVOKE' } });
    const reviewed = await checkHashes();
    assert.notEqual(reviewed.get(derived[0].id), changed.get(derived[0].id));
    await db.qualityAnalysis.create({ data: { benchmarkRunId: target.id, artifactId: analysis.artifactId, status: 'SUSPECT',
      metricModelId: analysis.metricModelId, analysisWorkerVersion: 'authoritative-analysis/hash-regression', analysisProvenance: {}, createdAt: new Date(Date.now() + 1000) } });
    const replaced = await checkHashes();
    assert.notEqual(replaced.get(derived[0].id), reviewed.get(derived[0].id), 'latest analysis selection must remain part of the exact state digest');
  } finally { await removeCorpusFixture(db, prefix); await db.$disconnect(); }
});
