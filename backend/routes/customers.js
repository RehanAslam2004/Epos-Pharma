const express = require('express');
const { dbRun, dbGet, dbAll, dbExec, saveDb } = require('../database');
const { requireAdmin } = require('../middlewares/auth');

const router = express.Router();

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// GET /api/customers
router.get('/', (req, res) => {
    try {
        const { search, type } = req.query;
        let query = 'SELECT * FROM customers WHERE 1=1';
        const params = [];
        if (search) { query += ' AND (name LIKE ? OR phone LIKE ? OR email LIKE ?)'; const s = `%${search}%`; params.push(s, s, s); }
        if (type) { query += ' AND type = ?'; params.push(type); }
        query += ' ORDER BY name ASC';
        res.json(dbAll(query, params));
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/customers/stats
router.get('/stats', (req, res) => {
    try {
        const total = dbGet('SELECT COUNT(*) as count FROM customers');
        const newThisMonth = dbGet("SELECT COUNT(*) as count FROM customers WHERE strftime('%Y-%m', created_at) = strftime('%Y-%m', 'now')");
        const topCustomers = dbAll(`SELECT c.id, c.name, c.phone, c.type, COALESCE(SUM(CASE WHEN s.status != 'returned' THEN s.total ELSE 0 END), 0) as total_spent, COUNT(CASE WHEN s.status != 'returned' THEN s.id END) as purchase_count FROM customers c LEFT JOIN sales s ON c.id = s.customer_id GROUP BY c.id ORDER BY total_spent DESC LIMIT 5`);
        res.json({ total: total.count, newThisMonth: newThisMonth.count, topCustomers });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/customers/:id
router.get('/:id', (req, res) => {
    try {
        const customer = dbGet('SELECT * FROM customers WHERE id = ?', [parseInt(req.params.id, 10)]);
        if (!customer) return res.status(404).json({ error: 'Customer not found' });
        res.json(customer);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/customers/:id/purchases
router.get('/:id/purchases', (req, res) => {
    try {
        const purchases = dbAll(`SELECT s.*, GROUP_CONCAT(si.product_name, ', ') as products FROM sales s LEFT JOIN sale_items si ON s.id = si.sale_id WHERE s.customer_id = ? GROUP BY s.id ORDER BY s.date DESC`, [parseInt(req.params.id, 10)]);
        res.json(purchases);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/customers
router.post('/', (req, res) => {
    try {
        const { name, phone, email, address, type, notes, cnic } = req.body;
        if (!name || !String(name).trim()) return res.status(400).json({ error: 'Name is required' });
        const result = dbRun('INSERT INTO customers (name, phone, email, address, type, notes, cnic) VALUES (?, ?, ?, ?, ?, ?, ?)', [String(name).trim(), phone || '', email || '', address || '', type || 'walk-in', notes || '', cnic || '']);
        const customer = dbGet('SELECT * FROM customers WHERE id = ?', [result.lastInsertRowid]);
        res.json(customer);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/customers/:id
router.put('/:id', (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const existing = dbGet('SELECT id FROM customers WHERE id = ?', [id]);
        if (!existing) return res.status(404).json({ error: 'Customer not found' });

        const { name, phone, email, address, type, notes, cnic } = req.body;
        if (!name || !String(name).trim()) return res.status(400).json({ error: 'Name is required' });
        dbRun('UPDATE customers SET name = ?, phone = ?, email = ?, address = ?, type = ?, notes = ?, cnic = ? WHERE id = ?', [String(name).trim(), phone || '', email || '', address || '', type || 'walk-in', notes || '', cnic || '', id]);
        const customer = dbGet('SELECT * FROM customers WHERE id = ?', [id]);
        res.json(customer);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE /api/customers/:id
router.delete('/:id', requireAdmin, (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const customer = dbGet('SELECT id, name FROM customers WHERE id = ?', [id]);
        if (!customer) return res.status(404).json({ error: 'Customer not found' });
        if (customer.name === 'Walk-in Customer') {
            return res.status(400).json({ error: 'Cannot delete the default Walk-in Customer' });
        }
        dbRun('DELETE FROM customers WHERE id = ?', [id]);
        res.json({ message: 'Customer deleted' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/customers/:id/ledger
// Returns a combined, sorted chronological history of Sales (debit) and Payments (credit) without double-counting
router.get('/:id/ledger', (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const customer = dbGet('SELECT * FROM customers WHERE id = ?', [id]);
        if (!customer) return res.status(404).json({ error: 'Customer not found' });

        const sales = dbAll(`SELECT id, 'Sale #' || id as reference, total as debit, 0 as credit, date, 'sale' as type FROM sales WHERE customer_id = ? AND status != 'returned'`, [id]);
        const payments = dbAll(`SELECT id, reference, 0 as debit, amount as credit, date, 'payment' as type FROM customer_payments WHERE customer_id = ?`, [id]);

        // Sort ascending by date, placing sales before payments on identical timestamps
        const ledger = [...sales, ...payments].sort((a, b) => {
            const diff = new Date(a.date) - new Date(b.date);
            if (diff !== 0) return diff;
            return a.type === 'sale' ? -1 : 1;
        });

        let currentBalance = 0;
        const ledgerWithBalance = ledger.map(entry => {
            currentBalance = round2(currentBalance + entry.debit - entry.credit);
            return { ...entry, running_balance: currentBalance };
        });

        res.json({ customer, ledger: ledgerWithBalance.reverse() });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/customers/:id/payment
// Record a manual payment to settle outstanding balance
router.post('/:id/payment', (req, res) => {
    let txActive = false;
    try {
        const id = parseInt(req.params.id, 10);
        const existing = dbGet('SELECT id FROM customers WHERE id = ?', [id]);
        if (!existing) return res.status(404).json({ error: 'Customer not found' });

        const { amount, method, reference, date } = req.body;
        const paymentAmount = round2(parseFloat(amount));

        if (!Number.isFinite(paymentAmount) || paymentAmount <= 0) {
            return res.status(400).json({ error: 'Valid positive payment amount required' });
        }

        dbExec('BEGIN TRANSACTION');
        txActive = true;

        const insert = dbRun(`
            INSERT INTO customer_payments (customer_id, amount, method, reference, date)
            VALUES (?, ?, ?, ?, COALESCE(?, datetime('now')))
        `, [id, paymentAmount, method || 'cash', reference || 'Manual Payment', date || null], true);

        // FIFO Payment Allocation (strictly excluding paid and returned sales)
        let remainingPayment = paymentAmount;
        const unpaidSales = dbAll(`
            SELECT id, total, paid_amount
            FROM sales
            WHERE customer_id = ? AND status NOT IN ('paid', 'returned')
            ORDER BY date ASC, id ASC
        `, [id]);

        for (const sale of unpaidSales) {
            if (remainingPayment <= 0) break;

            const amountNeeded = round2(sale.total - sale.paid_amount);
            if (amountNeeded <= 0) continue;

            const amountToApply = round2(Math.min(amountNeeded, remainingPayment));
            if (amountToApply > 0) {
                const newPaidAmount = round2(sale.paid_amount + amountToApply);
                const newStatus = newPaidAmount >= sale.total ? 'paid' : 'partial';

                dbRun(`UPDATE sales SET paid_amount = ?, status = ? WHERE id = ?`, [newPaidAmount, newStatus, sale.id], true);
                remainingPayment = round2(remainingPayment - amountToApply);
            }
        }

        dbRun(`UPDATE customers SET balance = ROUND(balance - ?, 2) WHERE id = ?`, [paymentAmount, id], true);

        dbExec('COMMIT');
        txActive = false;
        saveDb();

        const customer = dbGet('SELECT * FROM customers WHERE id = ?', [id]);
        res.json({ success: true, payment_id: insert.lastInsertRowid, new_balance: customer.balance });
    } catch (err) {
        if (txActive) { try { dbExec('ROLLBACK'); } catch { } }
        res.status(500).json({ error: err.message });
    }
});

module.exports = router;
