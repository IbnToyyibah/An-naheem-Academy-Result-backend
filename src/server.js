import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import authRoutes from './routes/auth.routes.js';
import adminRoutes from './routes/admin.routes.js';
import studentRoutes from './routes/student.routes.js';
import lookupRoutes from './routes/lookup.routes.js';
import resultRoutes from './routes/result.routes.js';
import parentRoutes from './routes/parent.routes.js';
import publicRoutes from './routes/public.routes.js';
import paymentRoutes from './routes/payment.routes.js';
import resultAccessRoutes from './routes/resultAccess.routes.js';
import resultTokenRoutes from './routes/resultToken.routes.js';
import resultUploadRoutes from './routes/resultUpload.routes.js';
import paymentAdminRoutes from './routes/paymentAdmin.routes.js';
import ebookRoutes from './routes/ebook.routes.js';
import { errorHandler, notFound } from './middleware/errors.js';
import { connectDb, getDbConnectionError, isDbConnected } from './config/db.js';
import { normalizeClientOrigin } from './utils/clientOrigin.js';

const app = express();
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.join(__dirname, '..', '.env') });

const allowedOrigins = new Set([
  'https://annaheem-academy-results.vercel.app',
  'https://an-naheemacademy.vercel.app',
  'https://an-naheem-academy-result-seven.vercel.app',
  ...String(process.env.CLIENT_URL || '')
    .split(',')
    .map((url) => url.trim())
    .filter(Boolean)
    .map(normalizeClientOrigin)
]);

app.use(cors({
  origin(origin, callback) {
    const isLocalDevelopmentOrigin = process.env.NODE_ENV !== 'production'
      && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin || '');

    callback(null, !origin || allowedOrigins.has(origin) || isLocalDevelopmentOrigin);
  },
  credentials: false,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-Access-Code', 'X-Result-Token', 'X-Payment-Token'],
  maxAge: 3600
}));

// Helmet AFTER CORS so it doesn't override headers
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(express.json({
  verify: (req, _res, buf) => {
    req.rawBody = buf;
  }
}));
app.use(express.urlencoded({ extended: true }));

const requestLogFormat = process.env.REQUEST_LOG_FORMAT || 'tiny';
const enableRequestLogging = process.env.DISABLE_REQUEST_LOGS !== 'true';

app.use(morgan(requestLogFormat, {
  skip: (req, res) => {
    if (!enableRequestLogging) return true;
    if (req.method === 'OPTIONS') return true;
    if (req.path === '/health' || req.path === '/api/health') return true;
    return false;
  },
  stream: {
    write: (message) => process.stdout.write(message)
  }
}));

app.use('/uploads', express.static(path.join(__dirname, '..', 'uploads')));

app.get('/health', (_req, res) => res.json({ status: 'ok' }));
// Public API health check (no auth required) — useful for frontend probes and uptime checks
app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));
app.use('/api', (_req, res, next) => {
  if (isDbConnected()) {
    next();
    return;
  }

  const detail = getDbConnectionError()?.message;
  res.status(503).json({
    message: detail
      ? `Database unavailable: ${detail}`
      : 'Database unavailable. Set MONGODB_URI in backend/.env or start local MongoDB.'
  });
});
app.use('/api/auth', authRoutes);
app.use('/api/admin/payments', paymentAdminRoutes);
app.use('/api/admin/ebooks', ebookRoutes);
app.use('/api/ebooks', ebookRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/students', studentRoutes);
app.use('/api/public', publicRoutes);
app.use('/api/payments', paymentRoutes);
app.use('/api/result-access', resultAccessRoutes);
app.use('/api/results', resultUploadRoutes);
app.use('/api/results', resultTokenRoutes);
app.use('/api/results', resultRoutes);
app.use('/api/parent', parentRoutes);
app.use('/api', lookupRoutes);
app.use(notFound);
app.use(errorHandler);

const configuredPort = process.env.PORT || '5001';
const initialPort = Number(configuredPort);
if (!Number.isInteger(initialPort) || initialPort < 0 || initialPort > 65535) {
  throw new Error(`Invalid PORT value "${configuredPort}". Set PORT to a number from 0 to 65535.`);
}
let port = initialPort;
let reconnectTimer = null;

async function connectWithRetry() {
  try {
    await connectDb();
    if (reconnectTimer) {
      clearInterval(reconnectTimer);
      reconnectTimer = null;
    }
  } catch (error) {
    console.error(error.message);
    if (!reconnectTimer) {
      reconnectTimer = setInterval(() => {
        if (!isDbConnected()) {
          connectWithRetry();
        }
      }, 10000);
    }
  }
}

const server = app.listen(port, () => {
  port = server.address().port;
  console.log(`API listening on http://localhost:${port}`);
});

connectWithRetry();

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    const previousPort = port;
    port += 1;
    console.warn(`Port ${previousPort} is busy; trying backend port ${port}.`);
    server.close(() => server.listen(port));
    return;
  }

  throw error;
});
