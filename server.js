const express = require('express');
const session = require('express-session');
const flash = require('connect-flash');
const path = require('path');
const { initializeDb } = require('./db/schema');
const { setLocals } = require('./middleware/auth');
const { startScheduler } = require('./services/scheduler');

const app = express();
const PORT = process.env.PORT || 3000;

// Initialize database
initializeDb();

// EJS setup with layout support
const ejsLayouts = require('express-ejs-layouts');
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.set('layout', 'layout');

// Middleware
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.use(session({
  secret: process.env.SESSION_SECRET || 'coke-drum-inspection-portal-secret-key-2024',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 24 * 60 * 60 * 1000 } // 24 hours
}));

app.use(flash());
app.use(ejsLayouts);
app.use(setLocals);

// Routes
app.use('/', require('./routes/auth'));
app.use('/', require('./routes/vessels'));
app.use('/', require('./routes/inspections'));
app.use('/', require('./routes/reports'));
app.use('/', require('./routes/admin'));
app.use('/', require('./routes/analytics'));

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
  console.log(`  Default login: admin / admin123\n`);
});
