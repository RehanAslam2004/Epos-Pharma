const express = require('express');
const { dbGet, dbRun, dbAll, dbExec, saveDb } = require('../database');
const { requireAdminOrManager } = require('../middlewares/auth');

const router = express.Router();

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// GET /api/purchases
router.get('/', requireAdminOrManager, (req, res) => {
    try {
        const purchases = dbAll(`
            SELECT p.*, s.name as supplier_name, s.company as supplier_company
            FROM purchases p
            LEFT JOIN suppliers s ON p.supplier_id = s.id
            ORDER BY p.date DESC, p.id DESC
        `);
        res.json({ purchases });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// GET /api/purchases/:id
router.get('/:id', requireAdminOrManager, (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const purchase = dbGet(`
            SELECT p.*, s.name as supplier_name, s.company as supplier_company, s.phone as supplier_phone, s.address as supplier_address, s.ntn as supplier_ntn
            FROM purchases p
            LEFT JOIN suppliers s ON p.supplier_id = s.id
            WHERE p.id = ?
        `, [id]);

        if (!purchase) return res.status(404).json({ error: 'Purchase invoice not found' });

        const items = dbAll(`
            SELECT pi.*, prod.name as product_name, prod.barcode
            FROM purchase_items pi
            JOIN products prod ON pi.product_id = prod.id
            WHERE pi.purchase_id = ?
        `, [id]);

        res.json({ purchase, items });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// POST /api/purchases (Admin or Manager)
router.post('/', requireAdminOrManager, (req, res) => {
    const { supplier_id, invoice_number, paid_amount, payment_method, date, items } = req.body;

    if (!supplier_id || !Array.isArray(items) || items.length === 0) {
        return res.status(400).json({ error: 'Supplier and at least one item are required' });
    }

    const supplierId = parseInt(supplier_id, 10);
    const supplier = dbGet('SELECT id FROM suppliers WHERE id = ?', [supplierId]);
    if (!supplier) {
        return res.status(404).json({ error: 'Supplier not found' });
    }

    // Validate items and compute total server-side
    let computedTotal = 0;
    const validatedItems = [];
    for (const item of items) {
        const productId = parseInt(item.product_id, 10);
        const qty = parseInt(item.quantity, 10);
        const price = Number(item.purchase_price);

        if (!productId || !Number.isInteger(qty) || qty <= 0) {
            return res.status(400).json({ error: 'Each purchase item must have a valid product and positive integer quantity' });
        }
        if (!Number.isFinite(price) || price < 0) {
            return res.status(400).json({ error: 'Purchase price must be a non-negative number' });
        }

        const prod = dbGet('SELECT id, selling_price FROM products WHERE id = ? AND is_active = 1', [productId]);
        if (!prod) {
            return res.status(404).json({ error: `Product not found (ID: ${productId})` });
        }

        computedTotal = round2(computedTotal + qty * price);
        validatedItems.push({
            product_id: productId,
            quantity: qty,
            purchase_price: round2(price),
            sales_price: prod.selling_price || 0,
            batch: item.batch || '',
            expiry: item.expiry || null
        });
    }

    const parsedPaid = round2(Number(paid_amount) || 0);
    if (parsedPaid < 0 || parsedPaid > computedTotal) {
        return res.status(400).json({ error: 'Paid amount must be between 0 and total invoice amount' });
    }

    const derivedStatus = parsedPaid >= computedTotal ? 'paid' : (parsedPaid > 0 ? 'partial' : 'unpaid');
    const finalInvoiceNumber = String(invoice_number || '').trim() || `INV-${Date.now()}`;
    const normalizedDate = date ? (date.length === 10 ? `${date} 00:00:00` : date.replace('T', ' ').slice(0, 19)) : null;

    let txActive = false;
    try {
        dbExec('BEGIN TRANSACTION');
        txActive = true;

        // 1. Insert Purchase Record
        const insertPurchase = dbRun(`
            INSERT INTO purchases (invoice_number, supplier_id, total_amount, paid_amount, status, payment_method, date)
            VALUES (?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')))
        `, [finalInvoiceNumber, supplierId, computedTotal, parsedPaid, derivedStatus, payment_method || 'credit', normalizedDate], true);

        const purchaseId = insertPurchase.lastInsertRowid;

        // 2. Insert Items & Update Inventory
        for (const item of validatedItems) {
            dbRun(`
                INSERT INTO purchase_items (purchase_id, product_id, quantity, remaining_quantity, purchase_price, batch, expiry)
                VALUES (?, ?, ?, ?, ?, ?, ?)
            `, [purchaseId, item.product_id, item.quantity, item.quantity, item.purchase_price, item.batch, item.expiry], true);

            const batchResult = dbRun(`
                INSERT INTO batches (product_id, batch_number, supplier_id, purchase_price, sales_price, expiry_date, quantity_purchased, remaining_quantity, invoice_reference)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            `, [item.product_id, item.batch, supplierId, item.purchase_price, item.sales_price, item.expiry, item.quantity, item.quantity, purchaseId.toString()], true);

            const batchId = batchResult.lastInsertRowid;

            dbRun(`
                INSERT INTO stock_movements (product_id, batch_id, type, quantity, reference_id, notes)
                VALUES (?, ?, 'purchase', ?, ?, 'Purchased on Invoice')
            `, [item.product_id, batchId, item.quantity, purchaseId], true);

            dbRun(`
                UPDATE products
                SET stock = stock + ?, purchase_price = ?, updated_at = datetime('now')
                WHERE id = ?
            `, [item.quantity, item.purchase_price, item.product_id], true);
        }

        // 3. Update Supplier Ledger
        const liabilityIncrease = round2(computedTotal - parsedPaid);
        if (liabilityIncrease !== 0) {
            dbRun(`
                UPDATE suppliers
                SET balance = ROUND(balance + ?, 2)
                WHERE id = ?
            `, [liabilityIncrease, supplierId], true);
        }

        // 4. Log initial payment into ledger if paid > 0
        if (parsedPaid > 0) {
            dbRun(`
                INSERT INTO supplier_payments (supplier_id, amount, method, reference, date)
                VALUES (?, ?, ?, ?, COALESCE(?, datetime('now')))
            `, [supplierId, parsedPaid, payment_method || 'cash', `Initial payment for ${finalInvoiceNumber}`, normalizedDate], true);
        }

        dbExec('COMMIT');
        txActive = false;
        saveDb();

        res.status(201).json({ success: true, purchase_id: purchaseId, total_amount: computedTotal, status: derivedStatus });
    } catch (err) {
        if (txActive) {
            try { dbExec('ROLLBACK'); } catch { }
        }
        console.error("Purchase Transaction Failed:", err);
        if (err.message && err.message.includes('UNIQUE constraint failed')) {
            return res.status(400).json({ error: 'Invoice number already exists in the system.' });
        }
        res.status(500).json({ error: 'Failed to save purchase invoice. Entire transaction rolled back.' });
    }
});

module.exports = router;
