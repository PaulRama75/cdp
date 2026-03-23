const express = require('express');
const session = require('express-session');
const flash = require('connect-flash');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const path = require('path');
const { initializeDb } = require('./db/schema');
const { setLocals } = require('./middleware/auth');
const { startScheduler } = require('./services/scheduler');

const app = express();
const PORT = process.env.PORT || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

// Initialize database
initializeDb();

// Security: Helmet for HTTP headers (XSS, clickjacking, sniffing protection)
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", "https://cdn.jsdelivr.net", "https://cdnjs.cloudflare.com"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:", "blob:"],
      fontSrc: ["'self'", "https://cdn.jsdelivr.net"],
      connectSrc: ["'self'"],
      workerSrc: ["'self'", "blob:"]
    }
  },
  crossOriginEmbedderPolicy: false
}));

// Security: Rate limiting on login (max 10 attempts per 15 min)
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: 'Too many login attempts. Please try again in 15 minutes.',
  standardHeaders: true,
  legacyHeaders: false
});

// Security: General rate limiting (300 requests per 15 min)
const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false
});

app.use(generalLimiter);

// EJS setup with layout support
const ejsLayouts = require('express-ejs-layouts');
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.set('layout', 'layout');

// Trust proxy in production (for Render, Railway, etc.)
if (IS_PROD) {
  app.set('trust proxy', 1);
}

// Middleware
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Security: Secure session configuration
app.use(session({
  secret: process.env.SESSION_SECRET || 'coke-drum-inspection-portal-secret-key-2024',
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge: 24 * 60 * 60 * 1000, // 24 hours
    httpOnly: true,               // prevent XSS access to cookie
    secure: IS_PROD,              // HTTPS only in production
    sameSite: 'lax'               // CSRF protection
  }
}));

app.use(flash());
app.use(ejsLayouts);
app.use(setLocals);

// Security: Input sanitization middleware
app.use((req, res, next) => {
  function sanitize(obj) {
    if (typeof obj === 'string') {
      return obj.replace(/[<>]/g, c => c === '<' ? '&lt;' : '&gt;');
    }
    if (obj && typeof obj === 'object') {
      for (const key of Object.keys(obj)) {
        obj[key] = sanitize(obj[key]);
      }
    }
    return obj;
  }
  if (req.body) req.body = sanitize(req.body);
  if (req.query) req.query = sanitize(req.query);
  next();
});

// Apply login rate limiter
app.use('/login', loginLimiter);

// Routes
app.use('/', require('./routes/auth'));
app.use('/', require('./routes/vessels'));
app.use('/', require('./routes/inspections'));
app.use('/', require('./routes/reports'));
app.use('/', require('./routes/admin'));
app.use('/', require('./routes/analytics'));

// Serve uploaded files
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// Root redirect
app.get('/', (req, res) => {
  res.redirect(req.session.user ? '/dashboard' : '/login');
});

// Start scheduler
startScheduler();

// Start server
app.listen(PORT, () => {
  console.log(`\n  Coke Drum Inspection Portal`);
  console.log(`  Running at: http://localhost:${PORT}`);
  console.log(`  Environment: ${IS_PROD ? 'PRODUCTION' : 'development'}`);
  console.log(`  Default login: admin / admin123\n`);
});
