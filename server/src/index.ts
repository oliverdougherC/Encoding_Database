import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import morgan from 'morgan';
import { v4 as uuidv4 } from 'uuid';
import rateLimit from 'express-rate-limit';
import routes, { invalidateRouteCaches } from './routes.js';
import { prisma, connectDatabase, disconnectDatabase } from './db.js';
import crypto from 'node:crypto';
import path from 'node:path';
import { createV7EvidenceHealthMonitor, V7EvidenceHealthUnavailable } from './v7/operationalHealth.js';
import { startArtifactPipelineBackgroundWork, stopArtifactPipelineBackgroundWork } from './v7/artifacts.js';
import { publicCorpusReadiness, startPublicCorpusRefreshLoop } from './v7/corpusQuery.js';
import { createEvidenceReviewRouter } from './v7/reviews.js';
import { requireOperator, operatorIdentity } from './v7/operatorAuth.js';

export const app = express();

const isProd = process.env.NODE_ENV === 'production';

function integerSetting(name: string, fallback: number, max: number, min = 1): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function parseTrustProxySetting(value: string | undefined): boolean | number | string {
  const raw = String(value || '').trim();
  if (!raw) return false;
  const lower = raw.toLowerCase();
  if (lower === 'true') return true;
  if (lower === 'false') return false;
  const asNumber = Number(raw);
  if (Number.isInteger(asNumber) && asNumber >= 0) return asNumber;
  return raw;
}

const trustProxyRaw = process.env.TRUST_PROXY;
const trustProxyConfigured = typeof trustProxyRaw === 'string' && trustProxyRaw.trim() !== '';
if (isProd && !trustProxyConfigured) {
  console.warn('TRUST_PROXY is unset in production; defaulting to false. Set TRUST_PROXY explicitly for proxied deployments.');
}
// Trust reverse-proxy headers only when explicitly configured.
app.set('trust proxy', parseTrustProxySetting(trustProxyRaw));
// Hide implementation header
app.disable('x-powered-by');

// Security headers
app.use(helmet());

// Compression
app.use(compression());

// Request ID and logging
app.use((req, _res, next) => {
  const requestId = req.get('x-request-id');
  (req as any).requestId = requestId && /^[\w-]{1,80}$/.test(requestId) ? requestId : uuidv4();
  next();
});
morgan.token('id', (req: any) => req.requestId as string);
app.use(morgan((tokens: any, req, res) => {
  const call = (name: string, arg?: string) => {
    const fn = tokens[name] as ((req: any, res: any, arg?: string) => string) | undefined;
    try { return fn ? fn(req, res, arg) : ''; } catch { return ''; }
  };
  const record = {
    time: new Date().toISOString(),
    level: 'info',
    id: call('id'),
    method: call('method'),
    url: req.method === 'PUT' || /artifact-uploads/i.test(req.originalUrl)
      ? '[upload]' : req.originalUrl.split('?')[0],
    status: Number(call('status') || 0),
    length: call('res', 'content-length'),
    responseMs: Number(call('response-time') || 0),
    userAgent: call('req', 'user-agent'),
    remoteAddr: call('remote-addr'),
  } as const;
  return JSON.stringify(record);
}));

// CORS configuration (defaults assume hosting behind Nginx Proxy Manager at encodingdb.platinumlabs.dev)
const corsOriginEnv = process.env.CORS_ORIGIN || (isProd ? 'https://encodingdb.platinumlabs.dev' : '*');
const allowedOrigins = corsOriginEnv.split(',').map(v => v.trim()).filter(Boolean);
const isWildcard = corsOriginEnv === '*';
if (isProd && isWildcard) {
  console.error('CORS_ORIGIN is "*" in production. Please set explicit origins.');
}
const corsOptions = isWildcard
  ? (isProd
      ? {
          origin: (origin: string | undefined, callback: (err: Error | null, allowed?: boolean) => void) => {
            // In production, reject wildcard; only allow explicit list (which will be empty → deny)
            if (!origin) return callback(null, true);
            if (allowedOrigins.includes(origin)) return callback(null, true);
            return callback(new Error('Not allowed by CORS'));
          },
          credentials: true,
        }
      : { origin: true })
  : {
      origin: (origin: string | undefined, callback: (err: Error | null, allowed?: boolean) => void) => {
        if (!origin) return callback(null, true);
        if (allowedOrigins.includes(origin)) return callback(null, true);
        return callback(new Error('Not allowed by CORS'));
      },
      credentials: true,
    };
app.use(cors(corsOptions));

// Body parser with limit and raw body capture (for HMAC verification)
const bodyLimit = process.env.BODY_LIMIT || '1mb';
app.use(express.json({
  limit: bodyLimit,
  verify: (req, _res, buf) => {
    (req as any).rawBody = Buffer.from(buf);
  },
}));

// Optional HMAC verification for ingest endpoint
const ingestSecret = process.env.INGEST_HMAC_SECRET || '';
const maxSkewSeconds = integerSetting('INGEST_MAX_SKEW_SECONDS', 300, 86_400);
const seenSignatures = new Map<string, number>();

function isReplay(sig: string, nowMs: number): boolean {
  const exp = seenSignatures.get(sig);
  if (exp && exp > nowMs) return true;
  return false;
}

function rememberSignature(sig: string, nowMs: number, timestampSeconds: number): void {
  // A future timestamp remains admissible beyond now + skew. Fence the digest
  // until its signed timestamp actually leaves the acceptance window.
  seenSignatures.set(sig, (timestampSeconds + maxSkewSeconds) * 1000 + 1);
  // Best-effort cleanup to avoid unbounded growth
  if (seenSignatures.size > 5000) {
    const cutoff = nowMs;
    for (const [k, v] of seenSignatures.entries()) {
      if (v <= cutoff) seenSignatures.delete(k);
    }
  }
}

// In-memory submit token store
type TokenState = 'available' | 'in_flight' | 'used';
type TokenMeta = { ip: string; expMs: number; state: TokenState };
const tokenStore = new Map<string, TokenMeta>();
const submitTokenTtlSeconds = integerSetting('SUBMIT_TOKEN_TTL_SECONDS', 60, 86_400);
const ingestModeRaw = String(process.env.INGEST_MODE || 'public').trim().toLowerCase();
if (!['public', 'signed', 'hybrid'].includes(ingestModeRaw)) {
  throw new Error(`Invalid INGEST_MODE "${process.env.INGEST_MODE}". Expected public, signed, or hybrid.`);
}
const ingestMode = ingestModeRaw as 'public' | 'signed' | 'hybrid';
const powEnabled = String(process.env.POW_ENABLED || '0') === '1';
const powDifficulty = integerSetting('POW_DIFFICULTY', 0, 64, 0); // leading zero hex chars

// Periodic cleanup for in-memory stores to prevent memory leaks
const CLEANUP_INTERVAL_MS = 60_000; // 1 minute
setInterval(() => {
  const now = Date.now();

  // Clean up expired signatures
  for (const [sig, expMs] of seenSignatures.entries()) {
    if (expMs <= now) {
      seenSignatures.delete(sig);
    }
  }

  // Clean up expired/used tokens
  for (const [token, meta] of tokenStore.entries()) {
    if (meta.expMs < now || meta.state === 'used') {
      tokenStore.delete(token);
    }
  }
}, CLEANUP_INTERVAL_MS).unref(); // unref so it doesn't prevent graceful shutdown

function normalizeIp(ip: string | undefined): string {
  if (!ip) return '';
  // Normalize IPv4-mapped IPv6 addresses like ::ffff:1.2.3.4
  return ip.replace(/^::ffff:/i, '');
}

// Apply abuse controls before token issuance and submit authentication. All
// limiters use an IP-only key so rotating a client-controlled header cannot
// create a fresh quota bucket.
function ipRateLimitKey(req: express.Request): string {
  return normalizeIp(req.ip) || 'unknown';
}

const windowMs = integerSetting('RATE_LIMIT_WINDOW_MS', 60_000, 2_147_483_647);
const maxReqs = integerSetting('RATE_LIMIT_MAX', 300, Number.MAX_SAFE_INTEGER);
app.use(rateLimit({
  windowMs,
  max: maxReqs,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.path.startsWith('/health'),
  keyGenerator: ipRateLimitKey,
}));

const tokenWindowMs = integerSetting('SUBMIT_TOKEN_RATE_WINDOW_MS', 60_000, 2_147_483_647);
const tokenMax = integerSetting('SUBMIT_TOKEN_RATE_MAX', 60, Number.MAX_SAFE_INTEGER);
const tokenLimiter = rateLimit({
  windowMs: tokenWindowMs,
  max: tokenMax,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: ipRateLimitKey,
});
app.use(['/submit-token', '/submit/token', '/health/token'], (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
}, tokenLimiter);

const submitWindowMs = integerSetting('SUBMIT_RATE_WINDOW_MS', 60_000, 2_147_483_647);
const submitMax = integerSetting('SUBMIT_RATE_MAX', 30, Number.MAX_SAFE_INTEGER);
app.post('/submit', rateLimit({
  windowMs: submitWindowMs,
  max: submitMax,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: ipRateLimitKey,
}));

// Token endpoint - short-lived, one-time token bound to IP
const TOKEN_STORE_MAX_SIZE = 10_000;
function issueSubmitToken(req: express.Request, res: express.Response) {
  if (tokenStore.size >= TOKEN_STORE_MAX_SIZE) {
    return res.status(503).json({ error: 'Token store capacity exceeded. Try again later.' });
  }
  const token = crypto.randomBytes(16).toString('hex');
  const expMs = Date.now() + submitTokenTtlSeconds * 1000;
  tokenStore.set(token, { ip: normalizeIp(req.ip), expMs, state: 'available' });
  res.json({ token, exp: Math.floor(expMs / 1000), pow: powEnabled ? { difficulty: powDifficulty } : { difficulty: 0 } });
}
app.get('/submit-token', (req, res) => issueSubmitToken(req, res));
// Alternate path under /submit/ to ease proxy rules that already forward /submit/*
app.get('/submit/token', (req, res) => issueSubmitToken(req, res));

app.use('/submit', (req, res, next) => {
  if (req.method !== 'POST') {
    return next();
  }
  // Helper: validate HMAC if secret provided
  const validateHmac = (): true | { code: number; error: string } => {
    if (!ingestSecret) return { code: 401, error: 'missing_secret' };
    const tsHeader = String(req.headers['x-timestamp'] || '');
    const sigHeader = String(req.headers['x-signature'] || '').toLowerCase();
    const raw: Buffer | undefined = (req as any).rawBody;
    if (!tsHeader || !sigHeader || !raw) {
      return { code: 401, error: 'missing_signature' };
    }
    // Buffer.from(hex) silently truncates malformed input. Require an exact
    // digest so spelling variants cannot bypass the replay cache.
    if (!/^[0-9a-f]{64}$/.test(sigHeader)) {
      return { code: 401, error: 'invalid_signature' };
    }
    const now = Date.now();
    const ts = Number(tsHeader);
    if (!Number.isFinite(ts)) {
      return { code: 401, error: 'invalid_timestamp' };
    }
    const skew = Math.abs(now - ts * 1000);
    if (skew > maxSkewSeconds * 1000) {
      return { code: 401, error: 'timestamp_out_of_range' };
    }
    if (isReplay(sigHeader, now)) {
      return { code: 409, error: 'replay_detected' };
    }
    try {
      const expected = crypto
        .createHmac('sha256', ingestSecret)
        .update(`${tsHeader}.`)
        .update((req as any).rawBody)
        .digest('hex');
      const a = Buffer.from(sigHeader, 'hex');
      const b = Buffer.from(expected, 'hex');
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return { code: 401, error: 'invalid_signature' };
      }
      rememberSignature(sigHeader, now, ts);
      return true;
    } catch {
      return { code: 401, error: 'signature_verification_failed' };
    }
  };

  // Helper: validate token (+ optional PoW)
  const validateToken = (): true | { code: number; error: string } => {
    const token = String(req.headers['x-ingest-token'] || '');
    if (!token) return { code: 401, error: 'missing_token' };
    const meta = tokenStore.get(token);
    if (!meta) return { code: 401, error: 'invalid_token' };
    const now = Date.now();
    if (meta.state !== 'available') return { code: 409, error: 'token_used' };
    if (meta.expMs < now) return { code: 401, error: 'token_expired' };
    const reqIp = normalizeIp(req.ip);
    if (meta.ip && reqIp && meta.ip !== reqIp) {
      return { code: 401, error: 'ip_mismatch' };
    }
    if (powEnabled && powDifficulty > 0) {
      const nonce = String(req.headers['x-ingest-nonce'] || '');
      if (!nonce) return { code: 401, error: 'missing_nonce' };
      const h = crypto.createHash('sha256').update(`${token}.${nonce}`).digest('hex');
      const requiredPrefix = '0'.repeat(Math.max(0, Math.floor(powDifficulty)));
      if (!h.startsWith(requiredPrefix)) return { code: 401, error: 'invalid_pow' };
    }
    // Reserve the token while this request is running. Consume it only after a
    // successful durable response; validation and transient failures release it
    // so retrying the same request remains possible without allowing concurrent
    // reuse.
    meta.state = 'in_flight';
    let finished = false;
    res.once('finish', () => {
      finished = true;
      const current = tokenStore.get(token);
      if (current !== meta || current.state !== 'in_flight') return;
      current.state = res.statusCode >= 200 && res.statusCode < 300 ? 'used' : 'available';
    });
    res.once('close', () => {
      if (finished) return;
      const current = tokenStore.get(token);
      if (current === meta && current.state === 'in_flight') current.state = 'available';
    });
    return true;
  };

  // Decide based on ingest mode
  if (ingestMode === 'signed') {
    const ok = validateHmac();
    if (ok === true) return next();
    return res.status(ok.code).json({ error: ok.error });
  }
  if (ingestMode === 'public') {
    // Best-effort tokens: if provided, validate; otherwise accept unsigned to prioritize UX
    const hasToken = Boolean(req.headers['x-ingest-token']);
    if (hasToken) {
      const ok = validateToken();
      if (ok === true) return next();
      return res.status(ok.code).json({ error: ok.error });
    }
    return next();
  }
  // hybrid
  const okH = ingestSecret ? validateHmac() : { code: 401, error: 'no_hmac' };
  if (okH === true) return next();
  const hasToken = Boolean(req.headers['x-ingest-token']);
  if (hasToken) {
    const okT = validateToken();
    if (okT === true) return next();
    return res.status(okT.code).json({ error: okT.error });
  }
  return res.status(401).json({ error: 'authentication_required' });
});

// Health endpoints
let shuttingDown = false;
app.get('/health/live', (_req, res) => {
  res.json({ status: 'ok' });
});

app.get('/health/ready', async (_req, res) => {
  if (shuttingDown) return res.status(503).json({ status: 'degraded', error: 'shutting_down' });
  try {
    await prisma.$queryRaw`SELECT 1`;
    const corpus = await publicCorpusReadiness(prisma);
    res.status(corpus.ready ? 200 : 503).json({ status: corpus.ready ? 'ok' : 'degraded', corpus });
  } catch {
    res.status(503).json({ status: 'degraded', error: 'db_unreachable' });
  }
});

const evidenceHealthMonitor = createV7EvidenceHealthMonitor(prisma, {
  storageRoot: path.resolve(process.env.ARTIFACT_STORAGE_ROOT || path.join(process.cwd(), '.artifacts')),
  pendingUploadSeconds: Number(process.env.V7_PENDING_UPLOAD_ALERT_SECONDS || 900),
  pendingAnalysisSeconds: Number(process.env.V7_PENDING_ANALYSIS_ALERT_SECONDS || 1800),
  orphanStagingSeconds: Number(process.env.V7_ORPHAN_STAGING_ALERT_SECONDS || 3600),
  storageQuotaBytes: Number(process.env.ARTIFACT_STORAGE_QUOTA_BYTES || 0) || null,
  storageReserveBytes: Number(process.env.ARTIFACT_STORAGE_RESERVE_BYTES || 512 * 1024 * 1024),
  maxPendingUploads: Number(process.env.ARTIFACT_PENDING_UPLOAD_MAX || 500),
  maxPendingAnalyses: Number(process.env.ARTIFACT_PENDING_ANALYSIS_MAX || 500),
  maxConcurrentUploads: Number(process.env.ARTIFACT_UPLOAD_CONCURRENCY_MAX || 4),
  maxConcurrentAnalyses: Number(process.env.ARTIFACT_ANALYSIS_CONCURRENCY_MAX || 2),
});
const evidenceHealthLimiter = rateLimit({ windowMs: 60_000, max: 30, standardHeaders: true, legacyHeaders: false });
app.get('/health/v7-evidence', evidenceHealthLimiter, async (_req, res) => {
  try {
    const health = await evidenceHealthMonitor();
    res.status(health.status === 'ok' ? 200 : 503).json(health);
  } catch (error) {
    res.status(503).json({ status: 'degraded', reasons: ['evidence_health_unavailable'], ...(error instanceof V7EvidenceHealthUnavailable ? { failedAt: error.failedAt, retryAt: error.retryAt } : {}) });
  }
});

app.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});

// Health-based token endpoint (covered by nginx health.* routing)
app.get('/health/token', (req, res) => {
  // Reuse common issuance path so capacity checks and response shape stay consistent.
  return issueSubmitToken(req, res);
});

// Routes
app.use(createEvidenceReviewRouter({ client: prisma, authorize: requireOperator, reviewerIdentity: operatorIdentity, afterReview: invalidateRouteCaches }));
app.use(routes);

// 404 handler
app.use((req, res) => {
  res.status(404).json({ error: 'Not Found' });
});

// Error handler
// eslint-disable-next-line @typescript-eslint/no-unused-vars
app.use((err: any, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (err && (err.type === 'entity.too.large' || err.status === 413)) {
    return res.status(413).json({ error: 'Payload Too Large' });
  }
  if (err?.message === 'Not allowed by CORS') return res.status(403).json({ error: 'Origin denied' });
  if (err instanceof URIError) return res.status(400).json({ error: 'Invalid request path' });
  if (err instanceof SyntaxError) {
    return res.status(400).json({ error: 'Invalid JSON' });
  }
  console.error(JSON.stringify({
    time: new Date().toISOString(),
    level: 'error',
    id: (req as any).requestId,
    message: 'Unhandled error',
    error: err?.name || 'Error',
  }));
  res.status(500).json({ error: 'Internal Server Error' });
});

const port = process.env.PORT || 3001;
let server: ReturnType<typeof app.listen>;
let stopCorpusRefresh: (() => void) | undefined;

// Start server with explicit database connection
async function startServer() {
  try {
    // Connect to database before accepting requests
    await connectDatabase();
    stopCorpusRefresh = startPublicCorpusRefreshLoop(prisma);
    startArtifactPipelineBackgroundWork();

    server = app.listen(port, () => {
      console.log(`server listening on ${port}`);
    });

    // Tune server timeouts
    server.headersTimeout = 65_000; // allow a bit over common proxy timeouts
    const uploadDeadlineMs = Number(process.env.ARTIFACT_UPLOAD_DEADLINE_MS || 300_000);
    if (!Number.isFinite(uploadDeadlineMs) || uploadDeadlineMs < 1 || uploadDeadlineMs > 86_400_000) {
      throw new Error('ARTIFACT_UPLOAD_DEADLINE_MS must be within 1 ms and 24 hours');
    }
    server.requestTimeout = Math.max(65_000, uploadDeadlineMs + 30_000);
  } catch (err) {
    console.error('Failed to start server:', err);
    process.exit(1);
  }
}

// Graceful shutdown
async function shutdown(signal: string, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n${signal} received. Shutting down...`);
  stopCorpusRefresh?.();
  const stoppedBackground = stopArtifactPipelineBackgroundWork();
  // Force exit if not closed in time
  setTimeout(() => {
    console.error(JSON.stringify({ time: new Date().toISOString(), level: 'error', message: 'Forced shutdown' }));
    process.exit(1);
  }, 10_000).unref();
  try {
    await Promise.all([
      stoppedBackground,
      server ? new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) : Promise.resolve(),
    ]);
    await disconnectDatabase();
    process.exit(exitCode);
  } catch {
    console.error('Graceful shutdown failed');
    process.exit(1);
  }
}

if (process.env.SKIP_SERVER_START !== '1') {
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGHUP', () => shutdown('SIGHUP'));

  // Crash guards
  process.on('unhandledRejection', (reason) => {
    console.error('Unhandled Rejection', reason);
    void shutdown('unhandledRejection', 1);
  });
  process.on('uncaughtException', (error) => {
    console.error('Uncaught Exception', error);
    void shutdown('uncaughtException', 1);
  });

  // Start the server
  startServer();
}
