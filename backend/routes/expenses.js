const express = require('express');
const { dbRun, dbGet, dbAll } = require('../database');
const { requireAdmin, requireAdminOrManager } = require('../middlewares/auth');

const router = express.Router();

function normalizeSqliteDate(input) {
    if (!input) return null;
    const str = String(input).trim().replace('T', ' ').replace(/Z$/, '');
    if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return `${str} 00:00:00`;
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(str)) return `${str}:00`;
    return str.slice(0, 19);
}

// GET /api/expenses (Admin or Manager)
router.get('/', requireAdminOrManager, (req, res) => {
    try {
        const { from, to, category } = req.query;
        let query = `SELECT * FROM expenses WHERE 1=1`;
        const params = [];

        if (from) { query += ` AND date(date) >= ?`; params.push(from); }
        if (to) { query += ` AND date(date) <= ?`; params.push(to); }
        if (category) { query += ` AND category = ?`; params.push(category); }
        query += ` ORDER BY date DESC, id DESC`;

        const expenses = dbAll(query, params);
        res.json(expenses);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/expenses/summary (Admin or Manager)
router.get('/summary', requireAdminOrManager, (req, res) => {
    try {
        const thisMonth = dbGet(`SELECT COALESCE(SUM(amount), 0) as total FROM expenses WHERE strftime('%Y-%m', date) = strftime('%Y-%m', 'now')`);
        const today = dbGet(`SELECT COALESCE(SUM(amount), 0) as total FROM expenses WHERE date(date) = date('now')`);

        const byCategory = dbAll(`
            SELECT category, SUM(amount) as value
            FROM expenses
            WHERE strftime('%Y-%m', date) = strftime('%Y-%m', 'now')
            GROUP BY category
            ORDER BY value DESC
        `);

        res.json({ thisMonth: thisMonth.total, today: today.total, byCategory });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/expenses (Admin or Manager)
router.post('/', requireAdminOrManager, (req, res) => {
    try {
        const { date, category, amount, reference, notes } = req.body;
        const parsedAmount = Math.round((parseFloat(amount) || 0) * 100) / 100;
        if (!category || !String(category).trim()) return res.status(400).json({ error: 'Category is required' });
        if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) return res.status(400).json({ error: 'Amount must be greater than 0' });

        const normalizedDate = normalizeSqliteDate(date);
        const result = dbRun(
            `INSERT INTO expenses (date, category, amount, reference, notes) VALUES (COALESCE(?, datetime('now')), ?, ?, ?, ?)`,
            [normalizedDate, String(category).trim(), parsedAmount, reference || '', notes || '']
        );
        const expense = dbGet('SELECT * FROM expenses WHERE id = ?', [result.lastInsertRowid]);
        res.json(expense);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE /api/expenses/:id (Admin only)
router.delete('/:id', requireAdmin, (req, res) => {
    try {
        dbRun('DELETE FROM expenses WHERE id = ?', [parseInt(req.params.id, 10)]);
        res.json({ message: 'Expense deleted' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
