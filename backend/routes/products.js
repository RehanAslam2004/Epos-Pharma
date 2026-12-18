const express = require('express');
const { dbRun, dbGet, dbAll, dbExec, saveDb } = require('../database');
const { requireAdmin, requireAdminOrManager } = require('../middlewares/auth');

const router = express.Router();

// GET /api/products
router.get('/', (req, res) => {
    try {
        const { search, supplier_id, low_stock, expiring } = req.query;
        let query = `SELECT p.*, s.name as supplier_name FROM products p LEFT JOIN suppliers s ON p.supplier_id = s.id WHERE p.is_active = 1`;
        const params = [];

        if (search) {
            query += ` AND (p.name LIKE ? OR p.generic_name LIKE ? OR p.brand LIKE ? OR p.batch LIKE ? OR p.barcode LIKE ?)`;
            const s = `%${search}%`;
            params.push(s, s, s, s, s);
        }
        if (supplier_id) { query += ` AND p.supplier_id = ?`; params.push(parseInt(supplier_id, 10)); }
        if (low_stock === 'true') query += ` AND p.stock <= 10`;
        if (expiring === 'true') {
            query += ` AND (
                (p.expiry IS NOT NULL AND p.expiry != '' AND p.expiry <= date('now', '+60 days'))
                OR EXISTS (SELECT 1 FROM batches b WHERE b.product_id = p.id AND b.remaining_quantity > 0 AND b.expiry_date IS NOT NULL AND b.expiry_date != '' AND b.expiry_date <= date('now', '+60 days'))
            )`;
        }
        query += ` ORDER BY p.name ASC`;

        const products = dbAll(query, params);
        res.json(products);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/products/stats
router.get('/stats', (req, res) => {
    try {
        const total = dbGet('SELECT COUNT(*) as count FROM products WHERE is_active = 1');
        const lowStock = dbGet('SELECT COUNT(*) as count FROM products WHERE is_active = 1 AND stock <= 10');
        const expiring = dbGet("SELECT COUNT(*) as count FROM batches WHERE remaining_quantity > 0 AND expiry_date IS NOT NULL AND expiry_date != '' AND expiry_date >= date('now') AND expiry_date <= date('now', '+30 days')");
        const expired = dbGet("SELECT COUNT(*) as count FROM batches WHERE remaining_quantity > 0 AND expiry_date IS NOT NULL AND expiry_date != '' AND expiry_date < date('now')");
        const totalValue = dbGet('SELECT COALESCE(SUM(stock * selling_price), 0) as value FROM products WHERE is_active = 1');
        res.json({ total: total.count, lowStock: lowStock.count, expiring: expiring.count, expired: expired.count, totalValue: totalValue.value });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/products/:id
router.get('/:id', (req, res) => {
    try {
        const product = dbGet('SELECT p.*, s.name as supplier_name FROM products p LEFT JOIN suppliers s ON p.supplier_id = s.id WHERE p.id = ? AND p.is_active = 1', [parseInt(req.params.id, 10)]);
        if (!product) return res.status(404).json({ error: 'Product not found' });
        res.json(product);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/products (Admin or Manager)
router.post('/', requireAdminOrManager, (req, res) => {
    let txActive = false;
    try {
        const {
            name, brand, batch, expiry, purchase_price, selling_price, stock, barcode, supplier_id, category, description,
            generic_name, strength, form, pack_size, variant, unit, location, is_prescription_required, is_narcotic, tax_percentage, min_selling_price, allow_below_mrp
        } = req.body;

        if (!name || !String(name).trim()) return res.status(400).json({ error: 'Product name is required' });

        const parsedPurchase = Math.max(0, Number(purchase_price) || 0);
        const parsedSelling = Math.max(0, Number(selling_price) || 0);
        const parsedStock = Math.max(0, parseInt(stock, 10) || 0);
        const parsedMinPrice = Math.max(0, Number(min_selling_price) || 0);
        const parsedTax = Math.max(0, Math.min(100, Number(tax_percentage) || 0));

        let finalBarcode = barcode ? String(barcode).trim() : '';
        if (!finalBarcode) {
            const timestamp = Date.now().toString().slice(-10);
            const random = Math.floor(Math.random() * 100).toString().padStart(2, '0');
            finalBarcode = `EP${timestamp}${random}`;
        }

        const barcodeExists = dbGet('SELECT id FROM products WHERE barcode = ?', [finalBarcode]);
        if (barcodeExists) return res.status(409).json({ error: 'Barcode already exists' });

        dbExec('BEGIN TRANSACTION');
        txActive = true;

        const result = dbRun(
            `INSERT INTO products (name, brand, batch, expiry, purchase_price, selling_price, stock, barcode, supplier_id, category, description,
                generic_name, strength, form, pack_size, variant, unit, location, is_prescription_required, is_narcotic, tax_percentage, min_selling_price, allow_below_mrp, is_active)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
            [String(name).trim(), brand || '', batch || '', expiry || null, parsedPurchase, parsedSelling, parsedStock, finalBarcode, supplier_id || null, category || 'General', description || '',
                generic_name || '', strength || '', form || '', pack_size || '', variant || '', unit || '', location || '', is_prescription_required ? 1 : 0, is_narcotic ? 1 : 0, parsedTax, parsedMinPrice, allow_below_mrp === false ? 0 : 1],
            true
        );

        const productId = result.lastInsertRowid;

        // Keep batches & stock_movements in sync when initial stock is provided
        if (parsedStock > 0) {
            const batchRes = dbRun(
                `INSERT INTO batches (product_id, batch_number, supplier_id, purchase_price, sales_price, expiry_date, quantity_purchased, remaining_quantity, invoice_reference)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'INITIAL')`,
                [productId, batch || 'INITIAL', supplier_id || null, parsedPurchase, parsedSelling, expiry || null, parsedStock, parsedStock],
                true
            );
            dbRun(
                `INSERT INTO stock_movements (product_id, batch_id, type, quantity, reference_id, notes) VALUES (?, ?, 'adjustment', ?, ?, 'Initial stock on product creation')`,
                [productId, batchRes.lastInsertRowid, parsedStock, productId],
                true
            );
        }

        dbExec('COMMIT');
        txActive = false;
        saveDb();

        const product = dbGet('SELECT * FROM products WHERE id = ?', [productId]);
        res.json(product);
    } catch (err) {
        if (txActive) { try { dbExec('ROLLBACK'); } catch { } }
        res.status(500).json({ error: err.message });
    }
});

// PUT /api/products/:id (Admin or Manager)
router.put('/:id', requireAdminOrManager, (req, res) => {
    let txActive = false;
    try {
        const id = parseInt(req.params.id, 10);
        const existing = dbGet('SELECT * FROM products WHERE id = ? AND is_active = 1', [id]);
        if (!existing) return res.status(404).json({ error: 'Product not found' });

        const {
            name, brand, batch, expiry, purchase_price, selling_price, stock, barcode, supplier_id, category, description,
            generic_name, strength, form, pack_size, variant, unit, location, is_prescription_required, is_narcotic, tax_percentage, min_selling_price, allow_below_mrp
        } = req.body;

        const cleanName = String(name || existing.name).trim();
        if (!cleanName) return res.status(400).json({ error: 'Product name is required' });

        const parsedPurchase = Math.max(0, Number(purchase_price) || 0);
        const parsedSelling = Math.max(0, Number(selling_price) || 0);
        const parsedStock = Math.max(0, parseInt(stock, 10) || 0);
        const parsedMinPrice = Math.max(0, Number(min_selling_price) || 0);
        const parsedTax = Math.max(0, Math.min(100, Number(tax_percentage) || 0));

        const cleanBarcode = barcode !== undefined ? (String(barcode).trim() || null) : existing.barcode;
        if (cleanBarcode) {
            const barcodeExists = dbGet('SELECT id FROM products WHERE barcode = ? AND id != ?', [cleanBarcode, id]);
            if (barcodeExists) return res.status(409).json({ error: 'Barcode already exists' });
        }

        dbExec('BEGIN TRANSACTION');
        txActive = true;

        dbRun(
            `UPDATE products SET name = ?, brand = ?, batch = ?, expiry = ?, purchase_price = ?, selling_price = ?, stock = ?, barcode = ?, supplier_id = ?, category = ?, description = ?, updated_at = datetime('now'),
             generic_name = ?, strength = ?, form = ?, pack_size = ?, variant = ?, unit = ?, location = ?, is_prescription_required = ?, is_narcotic = ?, tax_percentage = ?, min_selling_price = ?, allow_below_mrp = ?
             WHERE id = ?`,
            [cleanName, brand || '', batch || '', expiry || null, parsedPurchase, parsedSelling, parsedStock, cleanBarcode, supplier_id || null, category || 'General', description || '',
                generic_name || '', strength || '', form || '', pack_size || '', variant || '', unit || '', location || '', is_prescription_required ? 1 : 0, is_narcotic ? 1 : 0, parsedTax, parsedMinPrice, allow_below_mrp === false ? 0 : 1, id],
            true
        );

        // Reconcile manual stock change with batches & audit trail
        const stockDelta = parsedStock - (existing.stock || 0);
        if (stockDelta > 0) {
            const batchRes = dbRun(
                `INSERT INTO batches (product_id, batch_number, supplier_id, purchase_price, sales_price, expiry_date, quantity_purchased, remaining_quantity, invoice_reference)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'MANUAL-ADJ')`,
                [id, batch || existing.batch || 'MANUAL-ADJ', supplier_id || existing.supplier_id || null, parsedPurchase, parsedSelling, expiry || existing.expiry || null, stockDelta, stockDelta],
                true
            );
            dbRun(
                `INSERT INTO stock_movements (product_id, batch_id, type, quantity, reference_id, notes) VALUES (?, ?, 'adjustment', ?, ?, 'Manual stock increase')`,
                [id, batchRes.lastInsertRowid, stockDelta, id],
                true
            );
        } else if (stockDelta < 0) {
            let toReduce = Math.abs(stockDelta);
            const batches = dbAll('SELECT id, remaining_quantity FROM batches WHERE product_id = ? AND remaining_quantity > 0 ORDER BY id DESC', [id]);
            for (const b of batches) {
                if (toReduce <= 0) break;
                const amt = Math.min(toReduce, b.remaining_quantity);
                dbRun('UPDATE batches SET remaining_quantity = remaining_quantity - ? WHERE id = ?', [amt, b.id], true);
                dbRun(`INSERT INTO stock_movements (product_id, batch_id, type, quantity, reference_id, notes) VALUES (?, ?, 'adjustment', ?, ?, 'Manual stock decrease')`, [id, b.id, -amt, id], true);
                toReduce -= amt;
            }
            if (toReduce > 0) {
                dbRun(`INSERT INTO stock_movements (product_id, batch_id, type, quantity, reference_id, notes) VALUES (?, NULL, 'adjustment', ?, ?, 'Manual stock decrease')`, [id, -toReduce, id], true);
            }
        }

        dbExec('COMMIT');
        txActive = false;
        saveDb();

        const product = dbGet('SELECT * FROM products WHERE id = ?', [id]);
        res.json(product);
    } catch (err) {
        if (txActive) { try { dbExec('ROLLBACK'); } catch { } }
        res.status(500).json({ error: err.message });
    }
});

// DELETE /api/products/:id (Admin only; soft-delete if historical records exist)
router.delete('/:id', requireAdmin, (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const existing = dbGet('SELECT id FROM products WHERE id = ?', [id]);
        if (!existing) return res.status(404).json({ error: 'Product not found' });

        const usedInSales = dbGet('SELECT id FROM sale_items WHERE product_id = ? LIMIT 1', [id]);
        const usedInPurchases = dbGet('SELECT id FROM purchase_items WHERE product_id = ? LIMIT 1', [id]);

        if (usedInSales || usedInPurchases) {
            dbRun('UPDATE products SET is_active = 0 WHERE id = ?', [id]);
            return res.json({ message: 'Product archived (has historical sales/purchase records)', archived: true });
        }

        dbRun('DELETE FROM products WHERE id = ?', [id]);
        res.json({ message: 'Product deleted' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
