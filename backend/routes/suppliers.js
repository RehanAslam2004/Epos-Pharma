const express = require('express');
const { dbRun, dbGet, dbAll, dbExec, saveDb } = require('../database');
const { requireAdmin, requireAdminOrManager } = require('../middlewares/auth');

const router = express.Router();

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// GET /api/suppliers
router.get('/', (req, res) => {
    try {
        const { search } = req.query;
        let query = 'SELECT * FROM suppliers WHERE 1=1';
        const params = [];
        if (search) { query += ' AND (name LIKE ? OR phone LIKE ? OR email LIKE ? OR company LIKE ?)'; const s = `%${search}%`; params.push(s, s, s, s); }
        query += ' ORDER BY name ASC';
        res.json(dbAll(query, params));
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/suppliers/:id
router.get('/:id', (req, res) => {
    try {
        const supplier = dbGet('SELECT * FROM suppliers WHERE id = ?', [parseInt(req.params.id, 10)]);
        if (!supplier) return res.status(404).json({ error: 'Supplier not found' });
        res.json(supplier);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/suppliers/:id/products
router.get('/:id/products', (req, res) => {
    try {
        res.json(dbAll('SELECT * FROM products WHERE supplier_id = ? AND is_active = 1 ORDER BY name ASC', [parseInt(req.params.id, 10)]));
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/suppliers (Admin or Manager)
router.post('/', requireAdminOrManager, (req, res) => {
    try {
        const { name, phone, email, address, company, ntn, balance, notes } = req.body;
        if (!name || !String(name).trim()) return res.status(400).json({ error: 'Name is required' });
        const result = dbRun(
            'INSERT INTO suppliers (name, phone, email, address, company, ntn, balance, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            [String(name).trim(), phone || '', email || '', address || '', company || '', ntn || '', round2(parseFloat(balance) || 0), notes || '']
        );
        const supplier = dbGet('SELECT * FROM suppliers WHERE id = ?', [result.lastInsertRowid]);
        res.json(supplier);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/suppliers/:id (Admin or Manager; does NOT overwrite ledger balance directly)
router.put('/:id', requireAdminOrManager, (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const existing = dbGet('SELECT id FROM suppliers WHERE id = ?', [id]);
        if (!existing) return res.status(404).json({ error: 'Supplier not found' });

        const { name, phone, email, address, company, ntn, notes } = req.body;
        if (!name || !String(name).trim()) return res.status(400).json({ error: 'Name is required' });
        dbRun(
            'UPDATE suppliers SET name = ?, phone = ?, email = ?, address = ?, company = ?, ntn = ?, notes = ? WHERE id = ?',
            [String(name).trim(), phone || '', email || '', address || '', company || '', ntn || '', notes || '', id]
        );
        const supplier = dbGet('SELECT * FROM suppliers WHERE id = ?', [id]);
        res.json(supplier);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE /api/suppliers/:id (Admin only)
router.delete('/:id', requireAdmin, (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const hasPurchases = dbGet('SELECT id FROM purchases WHERE supplier_id = ? LIMIT 1', [id]);
        if (hasPurchases) {
            return res.status(400).json({ error: 'Cannot delete supplier: There are purchase invoices linked to this supplier.' });
        }

        dbRun('UPDATE products SET supplier_id = NULL WHERE supplier_id = ?', [id]);
        dbRun('DELETE FROM supplier_payments WHERE supplier_id = ?', [id]);
        dbRun('DELETE FROM suppliers WHERE id = ?', [id]);
        res.json({ message: 'Supplier deleted' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/suppliers/:id/ledger
// Returns a combined, sorted chronological history of Purchases (debit) and Payments (credit) without double-counting
router.get('/:id/ledger', (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const supplier = dbGet('SELECT * FROM suppliers WHERE id = ?', [id]);
        if (!supplier) return res.status(404).json({ error: 'Supplier not found' });

        const purchases = dbAll(`SELECT id, invoice_number as reference, total_amount as debit, 0 as credit, date, 'purchase' as type FROM purchases WHERE supplier_id = ?`, [id]);
        const payments = dbAll(`SELECT id, reference, 0 as debit, amount as credit, date, 'payment' as type FROM supplier_payments WHERE supplier_id = ?`, [id]);

        const ledger = [...purchases, ...payments].sort((a, b) => {
            const diff = new Date(a.date) - new Date(b.date);
            if (diff !== 0) return diff;
            return a.type === 'purchase' ? -1 : 1;
        });

        let currentBalance = 0;
        const ledgerWithBalance = ledger.map(entry => {
            currentBalance = round2(currentBalance + entry.debit - entry.credit);
            return { ...entry, running_balance: currentBalance };
        });

        res.json({ supplier, ledger: ledgerWithBalance.reverse() });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/suppliers/:id/payment (Admin or Manager)
router.post('/:id/payment', requireAdminOrManager, (req, res) => {
    let txActive = false;
    try {
        const id = parseInt(req.params.id, 10);
        const existing = dbGet('SELECT id FROM suppliers WHERE id = ?', [id]);
        if (!existing) return res.status(404).json({ error: 'Supplier not found' });

        const { amount, method, reference, date } = req.body;
        const paymentAmount = round2(parseFloat(amount));

        if (!Number.isFinite(paymentAmount) || paymentAmount <= 0) {
            return res.status(400).json({ error: 'Valid positive payment amount required' });
        }

        dbExec('BEGIN TRANSACTION');
        txActive = true;

        const insert = dbRun(`
            INSERT INTO supplier_payments (supplier_id, amount, method, reference, date)
            VALUES (?, ?, ?, ?, COALESCE(?, datetime('now')))
        `, [id, paymentAmount, method || 'cash', reference || 'Manual Payment', date || null], true);

        // FIFO Payment Allocation
        let remainingPayment = paymentAmount;
        const unpaidPurchases = dbAll(`
            SELECT id, total_amount, paid_amount
            FROM purchases
            WHERE supplier_id = ? AND status != 'paid'
            ORDER BY date ASC, id ASC
        `, [id]);

        for (const purchase of unpaidPurchases) {
            if (remainingPayment <= 0) break;

            const amountNeeded = round2(purchase.total_amount - purchase.paid_amount);
            if (amountNeeded <= 0) continue;

            const amountToApply = round2(Math.min(amountNeeded, remainingPayment));
            if (amountToApply > 0) {
                const newPaidAmount = round2(purchase.paid_amount + amountToApply);
                const newStatus = newPaidAmount >= purchase.total_amount ? 'paid' : 'partial';

                dbRun(`UPDATE purchases SET paid_amount = ?, status = ? WHERE id = ?`, [newPaidAmount, newStatus, purchase.id], true);
                remainingPayment = round2(remainingPayment - amountToApply);
            }
        }

        dbRun(`UPDATE suppliers SET balance = ROUND(balance - ?, 2) WHERE id = ?`, [paymentAmount, id], true);

        dbExec('COMMIT');
        txActive = false;
        saveDb();

        const supplier = dbGet('SELECT * FROM suppliers WHERE id = ?', [id]);
        res.json({ success: true, payment_id: insert.lastInsertRowid, new_balance: supplier.balance });
    } catch (err) {
        if (txActive) { try { dbExec('ROLLBACK'); } catch { } }
        res.status(500).json({ error: err.message });
    }
});

module.exports = router;
