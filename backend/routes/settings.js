const express = require('express');
const path = require('path');
const fs = require('fs');
const { dbRun, dbGet, dbAll, getDbPath, getDatabase, closeDatabase, saveDb } = require('../database');
const { requireAdmin, invalidateTrialCache } = require('../middlewares/auth');
const { getBackupDir } = require('../backupService');
const { getMachineId, validateLicenseKey } = require('../../utils/license');

const router = express.Router();

const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'ascii');

function isValidSqliteBuffer(buf) {
    return Buffer.isBuffer(buf) && buf.length >= 16 && buf.subarray(0, 16).equals(SQLITE_HEADER);
}

function isValidSqliteFile(filePath) {
    try {
        const fd = fs.openSync(filePath, 'r');
        const header = Buffer.alloc(16);
        const bytesRead = fs.readSync(fd, header, 0, 16, 0);
        fs.closeSync(fd);
        return bytesRead === 16 && header.equals(SQLITE_HEADER);
    } catch {
        return false;
    }
}

// GET /api/settings
router.get('/', (req, res) => {
    try {
        const settings = dbGet('SELECT * FROM settings LIMIT 1');
        res.json(settings);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/settings/network
router.get('/network', (req, res) => {
    try {
        const os = require('os');
        const interfaces = os.networkInterfaces();
        let ip = '127.0.0.1';
        for (const name of Object.keys(interfaces)) {
            for (const iface of interfaces[name]) {
                if (iface.family === 'IPv4' && !iface.internal) {
                    ip = iface.address;
                    break;
                }
            }
        }
        res.json({ ip });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// PUT /api/settings (Admin only)
router.put('/', requireAdmin, (req, res) => {
    try {
        const { pharmacy_name, phone, address, email, payment_methods, theme, currency, tax_rate, invoice_type, printer_interface, expense_categories, amount_for_one_point, loyalty_discount_per_point } = req.body;
        const parsedTax = Math.max(0, Math.min(100, parseFloat(tax_rate) || 0));
        const parsedAmtPerPt = Math.max(0, parseFloat(amount_for_one_point) || 0);
        const parsedDiscPerPt = Math.max(0, parseFloat(loyalty_discount_per_point) || 0);

        dbRun(
            `UPDATE settings SET pharmacy_name = ?, phone = ?, address = ?, email = ?, payment_methods = ?, theme = ?, currency = ?, tax_rate = ?, invoice_type = ?, printer_interface = ?, expense_categories = ?, amount_for_one_point = ?, loyalty_discount_per_point = ? WHERE id = 1`,
            [pharmacy_name || 'EPOS Pharma', phone || '', address || '', email || '',
            typeof payment_methods === 'string' ? payment_methods : JSON.stringify(payment_methods || []),
            theme || 'green', currency || 'PKR', parsedTax, invoice_type || 'A6', printer_interface || '',
            typeof expense_categories === 'string' ? expense_categories : JSON.stringify(expense_categories || ["Rent", "Electricity", "Salaries", "Supplies", "Other"]),
            parsedAmtPerPt,
            parsedDiscPerPt]
        );
        const settings = dbGet('SELECT * FROM settings LIMIT 1');
        res.json(settings);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/settings/trial
router.get('/trial', (req, res) => {
    try {
        const trial = dbGet('SELECT * FROM trial_license LIMIT 1');
        const machine_id = trial?.machine_id || getMachineId();

        if (!trial) return res.json({ is_licensed: false, days_remaining: 0, machine_id });
        if (trial.is_licensed) return res.json({ is_licensed: true, license_key: trial.license_key, activation_date: trial.activation_date, machine_id });

        const now = new Date();
        const end = new Date(trial.trial_end);
        const daysRemaining = Math.max(0, Math.ceil((end - now) / (1000 * 60 * 60 * 24)));
        res.json({ is_licensed: false, trial_start: trial.trial_start, trial_end: trial.trial_end, days_remaining: daysRemaining, trial_expired: daysRemaining <= 0, machine_id });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/settings/license
router.post('/license', (req, res) => {
    try {
        const { license_key } = req.body;
        if (!license_key) return res.status(400).json({ error: 'License key is required' });

        const trial = dbGet('SELECT * FROM trial_license LIMIT 1');
        if (!trial) return res.status(500).json({ error: 'System not initialized properly' });

        const isValid = validateLicenseKey(trial.machine_id, license_key);
        if (!isValid) return res.status(400).json({ error: 'Invalid license key for this machine' });

        dbRun(`UPDATE trial_license SET license_key = ?, activation_date = datetime('now'), is_licensed = 1 WHERE id = ?`, [license_key.trim(), trial.id]);
        invalidateTrialCache();
        res.json({ message: 'License activated successfully', is_licensed: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/settings/backup (Admin only)
router.post('/backup', requireAdmin, (req, res) => {
    try {
        saveDb();
        const dbPath = getDbPath();
        const backupDir = getBackupDir();

        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const backupFile = path.join(backupDir, `backup_${timestamp}.sqlite`);
        fs.copyFileSync(dbPath, backupFile);

        const stats = fs.statSync(backupFile);
        dbRun('INSERT INTO backups (backup_file, size) VALUES (?, ?)', [backupFile, stats.size]);
        res.json({ message: 'Backup created successfully', file: backupFile, size: stats.size });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/settings/upload-backup (Admin only)
router.post('/upload-backup', requireAdmin, (req, res) => {
    try {
        const { fileName, data } = req.body;
        if (!data || typeof data !== 'string') return res.status(400).json({ error: 'No backup data provided' });

        const buffer = Buffer.from(data, 'base64');
        if (!isValidSqliteBuffer(buffer)) {
            return res.status(400).json({ error: 'Invalid backup file: not a valid SQLite database' });
        }

        const backupDir = getBackupDir();
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const baseName = fileName ? path.basename(String(fileName)).replace(/[^a-z0-9._-]/gi, '_') : `uploaded_${timestamp}.sqlite`;
        const normalizedName = baseName.endsWith('.sqlite') || baseName.endsWith('.db')
            ? baseName.replace(/\.db$/i, '.sqlite')
            : `${baseName}.sqlite`;
        const backupFile = path.join(backupDir, `${timestamp}_${normalizedName}`);

        fs.writeFileSync(backupFile, buffer);

        const stats = fs.statSync(backupFile);
        dbRun('INSERT INTO backups (backup_file, size) VALUES (?, ?)', [backupFile, stats.size]);

        res.json({ message: 'Backup uploaded successfully', file: backupFile, size: stats.size });
    } catch (err) {
        console.error('Upload backup error:', err);
        res.status(500).json({ error: err.message });
    }
});

// POST /api/settings/restore (Admin only, confined to backupDir, auto-reloads DB)
router.post('/restore', requireAdmin, async (req, res) => {
    try {
        const { backup_file } = req.body;
        if (!backup_file || typeof backup_file !== 'string') {
            return res.status(400).json({ error: 'Backup file path is required' });
        }

        const backupDir = path.resolve(getBackupDir());
        const resolvedBackup = path.resolve(backup_file);

        // Strictly prevent path traversal outside backupDir
        if (!resolvedBackup.startsWith(backupDir + path.sep)) {
            return res.status(400).json({ error: 'Invalid backup file location' });
        }

        if (!fs.existsSync(resolvedBackup) || !isValidSqliteFile(resolvedBackup)) {
            return res.status(400).json({ error: 'Backup file not found or is not a valid SQLite database' });
        }

        const dbPath = getDbPath();

        // Create a pre-restore safety backup before replacing
        saveDb();
        const safetyBackup = path.join(backupDir, `pre_restore_${new Date().toISOString().replace(/[:.]/g, '-')}.sqlite`);
        if (fs.existsSync(dbPath)) {
            fs.copyFileSync(dbPath, safetyBackup);
        }

        closeDatabase();
        const tmpPath = `${dbPath}.restore.tmp`;
        fs.copyFileSync(resolvedBackup, tmpPath);
        fs.renameSync(tmpPath, dbPath);

        // Re-initialize the database immediately so the server stays operational
        await getDatabase();
        invalidateTrialCache();

        res.json({ message: 'Database restored and reloaded successfully.' });
    } catch (err) {
        try { await getDatabase(); } catch { }
        res.status(500).json({ error: err.message });
    }
});

// GET /api/settings/backups (Admin only)
router.get('/backups', requireAdmin, (req, res) => {
    try {
        const backups = dbAll('SELECT * FROM backups ORDER BY date DESC');
        res.json(backups);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
