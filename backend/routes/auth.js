const express = require('express');
const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const { dbRun, dbGet, dbAll } = require('../database');
const { authMiddleware, requireAdmin } = require('../middlewares/auth');

const router = express.Router();

const ALLOWED_ROLES = ['admin', 'manager', 'staff', 'cashier'];

// In-memory login brute-force rate limiter (10 failed attempts per 15 min per IP+username)
const loginAttempts = new Map();
const MAX_ATTEMPTS = 10;
const WINDOW_MS = 15 * 60 * 1000;

function checkRateLimit(key) {
    const now = Date.now();
    const record = loginAttempts.get(key);
    if (!record || now > record.resetAt) {
        return { blocked: false };
    }
    if (record.count >= MAX_ATTEMPTS) {
        return { blocked: true, retryAfterSec: Math.ceil((record.resetAt - now) / 1000) };
    }
    return { blocked: false };
}

function recordFailedLogin(key) {
    const now = Date.now();
    const record = loginAttempts.get(key);
    if (!record || now > record.resetAt) {
        loginAttempts.set(key, { count: 1, resetAt: now + WINDOW_MS });
    } else {
        record.count += 1;
    }
}

function clearFailedLogin(key) {
    loginAttempts.delete(key);
}

// POST /api/auth/login
router.post('/login', (req, res) => {
    try {
        const { username, password } = req.body;
        if (!username || !password) return res.status(400).json({ error: 'Username and password are required' });

        const cleanUsername = String(username).trim();
        const rateKey = `${req.ip || 'local'}:${cleanUsername.toLowerCase()}`;
        const rate = checkRateLimit(rateKey);
        if (rate.blocked) {
            return res.status(429).json({ error: `Too many failed login attempts. Try again in ${Math.ceil(rate.retryAfterSec / 60)} minute(s).` });
        }

        const user = dbGet('SELECT * FROM users WHERE username = ?', [cleanUsername]);
        if (!user) {
            recordFailedLogin(rateKey);
            return res.status(401).json({ error: 'Invalid username or password' });
        }

        const valid = bcrypt.compareSync(String(password), user.password_hash);
        if (!valid) {
            recordFailedLogin(rateKey);
            return res.status(401).json({ error: 'Invalid username or password' });
        }

        clearFailedLogin(rateKey);
        const sessionToken = uuidv4();
        dbRun(
            `UPDATE users SET session_token = ?, session_expires_at = datetime('now', '+24 hours'), last_login = datetime('now') WHERE id = ?`,
            [sessionToken, user.id]
        );

        res.json({
            token: sessionToken,
            user: { id: user.id, username: user.username, full_name: user.full_name, role: user.role },
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/auth/logout
router.post('/logout', (req, res) => {
    try {
        const token = req.headers['x-session-token'];
        if (token) dbRun('UPDATE users SET session_token = NULL, session_expires_at = NULL WHERE session_token = ?', [token]);
        res.json({ message: 'Logged out successfully' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/auth/session
router.get('/session', (req, res) => {
    try {
        const token = req.headers['x-session-token'];
        if (!token) return res.status(401).json({ error: 'No session token' });
        const user = dbGet('SELECT id, username, full_name, role, session_expires_at FROM users WHERE session_token = ?', [token]);
        if (!user) return res.status(401).json({ error: 'Invalid session' });

        if (user.session_expires_at) {
            const expiresAt = new Date(user.session_expires_at.replace(' ', 'T') + (user.session_expires_at.includes('Z') ? '' : 'Z'));
            if (!Number.isNaN(expiresAt.getTime()) && expiresAt.getTime() < Date.now()) {
                dbRun('UPDATE users SET session_token = NULL, session_expires_at = NULL WHERE id = ?', [user.id]);
                return res.status(401).json({ error: 'Session expired' });
            }
        }

        res.json({ user: { id: user.id, username: user.username, full_name: user.full_name, role: user.role } });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// User Management - All require authentication
router.use('/users', authMiddleware);

// GET /api/auth/users
router.get('/users', requireAdmin, (req, res) => {
    try {
        const users = dbAll('SELECT id, username, full_name, role, last_login, created_at FROM users ORDER BY created_at DESC');
        res.json(users);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/auth/users
router.post('/users', requireAdmin, (req, res) => {
    try {
        const { username, password, full_name, role } = req.body;
        const cleanUsername = String(username || '').trim();
        const targetRole = role || 'staff';

        if (!cleanUsername || !password) return res.status(400).json({ error: 'Username and password are required' });
        if (String(password).length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
        if (!ALLOWED_ROLES.includes(targetRole)) return res.status(400).json({ error: 'Invalid role specified' });

        const exists = dbGet('SELECT id FROM users WHERE username = ?', [cleanUsername]);
        if (exists) return res.status(409).json({ error: 'Username already exists' });

        const hash = bcrypt.hashSync(String(password), 10);
        const result = dbRun('INSERT INTO users (username, password_hash, full_name, role) VALUES (?, ?, ?, ?)', [cleanUsername, hash, full_name || '', targetRole]);
        res.json({ id: result.lastInsertRowid, username: cleanUsername, full_name: full_name || '', role: targetRole });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/auth/users/:id
router.put('/users/:id', requireAdmin, (req, res) => {
    try {
        const targetId = parseInt(req.params.id, 10);
        const existing = dbGet('SELECT * FROM users WHERE id = ?', [targetId]);
        if (!existing) return res.status(404).json({ error: 'User not found' });

        const { username, password, full_name, role } = req.body;
        const cleanUsername = String(username || existing.username).trim();
        const targetRole = role || existing.role;

        if (!cleanUsername) return res.status(400).json({ error: 'Username is required' });
        if (!ALLOWED_ROLES.includes(targetRole)) return res.status(400).json({ error: 'Invalid role specified' });
        if (password && String(password).length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });

        const dup = dbGet('SELECT id FROM users WHERE username = ? AND id != ?', [cleanUsername, targetId]);
        if (dup) return res.status(409).json({ error: 'Username already exists' });

        // Prevent demoting the last admin
        if (existing.role === 'admin' && targetRole !== 'admin') {
            const adminCount = dbGet('SELECT COUNT(*) as c FROM users WHERE role = ?', ['admin']);
            if (adminCount.c <= 1) return res.status(400).json({ error: 'Cannot demote the last admin user' });
        }

        const revokeSession = Boolean(password) || targetRole !== existing.role;
        if (password) {
            const hash = bcrypt.hashSync(String(password), 10);
            dbRun(
                'UPDATE users SET username = ?, password_hash = ?, full_name = ?, role = ?, session_token = NULL, session_expires_at = NULL WHERE id = ?',
                [cleanUsername, hash, full_name || '', targetRole, targetId]
            );
        } else if (revokeSession) {
            dbRun(
                'UPDATE users SET username = ?, full_name = ?, role = ?, session_token = NULL, session_expires_at = NULL WHERE id = ?',
                [cleanUsername, full_name || '', targetRole, targetId]
            );
        } else {
            dbRun(
                'UPDATE users SET username = ?, full_name = ?, role = ? WHERE id = ?',
                [cleanUsername, full_name || '', targetRole, targetId]
            );
        }
        res.json({ message: 'User updated' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE /api/auth/users/:id
router.delete('/users/:id', requireAdmin, (req, res) => {
    try {
        const targetId = parseInt(req.params.id, 10);
        if (req.user && req.user.id === targetId) {
            return res.status(400).json({ error: 'Cannot delete your own active account' });
        }
        const user = dbGet('SELECT role FROM users WHERE id = ?', [targetId]);
        if (!user) return res.status(404).json({ error: 'User not found' });

        if (user.role === 'admin') {
            const adminCount = dbGet('SELECT COUNT(*) as c FROM users WHERE role = ?', ['admin']);
            if (adminCount.c <= 1) return res.status(400).json({ error: 'Cannot delete the last admin user' });
        }
        dbRun('DELETE FROM users WHERE id = ?', [targetId]);
        res.json({ message: 'User deleted' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
