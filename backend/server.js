const express = require('express');
const cors = require('cors');
const { getDatabase, dbGet } = require('./database');
const authRoutes = require('./routes/auth');
const productRoutes = require('./routes/products');
const salesRoutes = require('./routes/sales');
const customerRoutes = require('./routes/customers');
const supplierRoutes = require('./routes/suppliers');
const reportRoutes = require('./routes/reports');
const settingsRoutes = require('./routes/settings');
const setupRoutes = require('./routes/setup');
const printRoutes = require('./routes/print');
const { authMiddleware, requireAdminOrManager } = require('./middlewares/auth');
const { startAutomatedBackups } = require('./backupService');

function isAllowedOrigin(origin) {
    // Allow non-browser / packaged Electron (file:// sends 'null' or undefined)
    if (!origin || origin === 'null' || origin.startsWith('file://')) return true;
    try {
        const parsed = new URL(origin);
        const host = parsed.hostname;
        if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;
        // RFC1918 private LAN ranges for multi-register POS terminals
        if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
        if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
        if (/^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
        return false;
    } catch {
        return false;
    }
}

function createApp() {
    const app = express();

    // Security headers
    app.use((req, res, next) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('X-Frame-Options', 'DENY');
        res.setHeader('Referrer-Policy', 'no-referrer');
        next();
    });

    app.use(cors({
        origin(origin, callback) {
            if (isAllowedOrigin(origin)) return callback(null, true);
            return callback(new Error('Origin not allowed by CORS'));
        },
        methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'x-session-token'],
    }));
    app.use(express.json({ limit: '10mb' }));

    // Public routes
    app.use('/api/auth', authRoutes);
    app.use('/api/setup', setupRoutes);

    // Protected routes
    app.use('/api/products', authMiddleware, productRoutes);
    app.use('/api/sales', authMiddleware, salesRoutes);
    app.use('/api/customers', authMiddleware, customerRoutes);
    app.use('/api/suppliers', authMiddleware, supplierRoutes);
    app.use('/api/purchases', authMiddleware, require('./routes/purchases'));
    app.use('/api/expenses', authMiddleware, require('./routes/expenses'));
    app.use('/api/reports', authMiddleware, requireAdminOrManager, reportRoutes);
    app.use('/api/settings', authMiddleware, settingsRoutes);
    app.use('/api/print', authMiddleware, printRoutes);

    // Notifications endpoint (consistent with batch-level expiry tracking)
    app.get('/api/notifications', authMiddleware, (req, res) => {
        try {
            const alerts = [];
            const lowStock = dbGet("SELECT COUNT(*) as c FROM products WHERE is_active = 1 AND stock > 0 AND stock <= 10");
            if (lowStock && lowStock.c > 0) alerts.push({ type: 'warning', msg: `${lowStock.c} product(s) low on stock` });

            const expired = dbGet("SELECT COUNT(*) as c FROM batches WHERE remaining_quantity > 0 AND expiry_date IS NOT NULL AND expiry_date != '' AND expiry_date < date('now')");
            if (expired && expired.c > 0) alerts.push({ type: 'error', msg: `${expired.c} batch(es) expired` });

            const expiring = dbGet("SELECT COUNT(*) as c FROM batches WHERE remaining_quantity > 0 AND expiry_date IS NOT NULL AND expiry_date != '' AND expiry_date >= date('now') AND expiry_date <= date('now', '+30 days')");
            if (expiring && expiring.c > 0) alerts.push({ type: 'warning', msg: `${expiring.c} batch(es) expiring in 30 days` });

            res.json(alerts);
        } catch (e) { res.json([]); }
    });

    // Health check
    app.get('/api/health', (req, res) => {
        res.json({ status: 'ok', timestamp: new Date().toISOString() });
    });

    // Centralized error handler (avoid leaking stack traces)
    app.use((err, req, res, next) => {
        if (err && err.message === 'Origin not allowed by CORS') {
            return res.status(403).json({ error: 'Forbidden origin' });
        }
        console.error('Unhandled server error:', err);
        res.status(err.status || 500).json({ error: 'Internal server error' });
    });

    return app;
}

async function startServer(port = 3456) {
    // Initialize the database (async for sql.js)
    await getDatabase();
    console.log('Database initialized successfully');

    return new Promise((resolve) => {
        const app = createApp();

        // Start backup cron job
        startAutomatedBackups();

        const server = app.listen(port, '0.0.0.0', () => {
            console.log(`EPOS Pharma backend running on network port :${port}`);
            resolve(server);
        });
    });
}

module.exports = { createApp, startServer };
