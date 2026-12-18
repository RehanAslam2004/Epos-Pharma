const express = require('express');
const { dbRun, dbGet, dbAll, dbExec, saveDb } = require('../database');
const { requireAdmin } = require('../middlewares/auth');

const router = express.Router();

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

router.post('/', (req, res) => {
    let transactionActive = false;
    try {
        const {
            customer_id, items, discount, tax, payment_method, payment_details,
            notes, prescription_image, doctor_name, patient_name, patient_contact, points_redeemed
        } = req.body;

        if (!Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ error: 'At least one item is required' });
        }

        const settings = dbGet('SELECT * FROM settings LIMIT 1') || {};
        const loyalty_discount_per_point = Math.max(0, Number(settings.loyalty_discount_per_point) || 0);
        const amount_for_one_point = Math.max(0, Number(settings.amount_for_one_point) || 0);

        let customer = null;
        if (customer_id) {
            customer = dbGet('SELECT * FROM customers WHERE id = ?', [parseInt(customer_id, 10)]);
            if (!customer) return res.status(404).json({ error: 'Selected customer not found' });
        }

        const isCredit = payment_method === 'credit' || payment_method === 'unpaid';
        if (isCredit && (!customer || customer.type === 'walk-in')) {
            return res.status(400).json({ error: 'Credit sales require a registered (non-walk-in) customer' });
        }

        // Validate every line item & enforce pharmacy compliance server-side
        let subtotal = 0;
        let requiresPrescription = false;
        let hasNarcotic = false;
        const validatedItems = [];

        for (const rawItem of items) {
            const productId = parseInt(rawItem.product_id, 10);
            const qty = parseInt(rawItem.quantity, 10);
            const price = Number(rawItem.price);

            if (!productId || !Number.isInteger(qty) || qty <= 0) {
                return res.status(400).json({ error: 'Each item must have a valid product and a positive integer quantity' });
            }
            if (!Number.isFinite(price) || price < 0) {
                return res.status(400).json({ error: 'Item price must be a non-negative number' });
            }

            const prod = dbGet('SELECT * FROM products WHERE id = ? AND is_active = 1', [productId]);
            if (!prod) {
                return res.status(404).json({ error: `Product not found or inactive (ID: ${productId})` });
            }

            if (prod.min_selling_price > 0 && price < prod.min_selling_price) {
                return res.status(400).json({ error: `Price for ${prod.name} cannot be below minimum selling price (${prod.min_selling_price})` });
            }

            if (prod.is_prescription_required) requiresPrescription = true;
            if (prod.is_narcotic) {
                hasNarcotic = true;
                requiresPrescription = true;
            }

            const lineSubtotal = round2(price * qty);
            subtotal = round2(subtotal + lineSubtotal);
            validatedItems.push({
                product_id: productId,
                product_name: prod.name,
                quantity: qty,
                price: round2(price),
                subtotal: lineSubtotal,
                prod
            });
        }

        if (hasNarcotic && (!customer || !String(customer.cnic || '').trim())) {
            return res.status(400).json({ error: 'Narcotic/controlled drug sales require a registered customer with a valid CNIC' });
        }
        if (requiresPrescription && !String(doctor_name || '').trim()) {
            return res.status(400).json({ error: 'Doctor name is required for prescription or controlled medicines' });
        }

        const parsedPointsRedeemed = parseInt(points_redeemed, 10) || 0;
        if (parsedPointsRedeemed < 0) {
            return res.status(400).json({ error: 'Redeemed points cannot be negative' });
        }

        let pointsDiscount = 0;
        if (parsedPointsRedeemed > 0) {
            if (!customer) return res.status(400).json({ error: 'Customer is required to redeem points' });
            if ((customer.loyalty_points || 0) < parsedPointsRedeemed) {
                return res.status(400).json({ error: 'Insufficient loyalty points to redeem' });
            }
            pointsDiscount = round2(parsedPointsRedeemed * loyalty_discount_per_point);
        }

        const manualDiscount = Number(discount) || 0;
        const taxAmount = round2(Number(tax) || 0);
        if (manualDiscount < 0 || taxAmount < 0) {
            return res.status(400).json({ error: 'Discount and tax cannot be negative' });
        }

        const discountAmount = round2(Math.min(subtotal, manualDiscount + pointsDiscount));
        const total = round2(Math.max(0, subtotal - discountAmount + taxAmount));

        let earnedPoints = 0;
        if (customer && total > 0 && amount_for_one_point > 0) {
            earnedPoints = Math.floor(total / amount_for_one_point);
        }

        const todayIso = new Date().toISOString().slice(0, 10);

        dbExec('BEGIN TRANSACTION');
        transactionActive = true;

        const initialStatus = isCredit ? 'unpaid' : 'paid';
        const paidAmount = isCredit ? 0 : total;

        const saleResult = dbRun(
            `INSERT INTO sales (customer_id, subtotal, discount, tax, total, paid_amount, payment_method, payment_details, status, notes, prescription_image, doctor_name, patient_name, patient_contact) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [customer ? customer.id : null, subtotal, discountAmount, taxAmount, total, paidAmount, payment_method || 'cash', payment_details || '', initialStatus, notes || '', prescription_image || '', doctor_name || '', patient_name || '', patient_contact || ''],
            true
        );
        const saleId = saleResult.lastInsertRowid;

        // Process each item using strict FEFO (First-Expire-First-Out) excluding expired batches
        for (const item of validatedItems) {
            let remainingToDeduct = item.quantity;

            const saleItemResult = dbRun(
                `INSERT INTO sale_items (sale_id, product_id, product_name, quantity, price, subtotal) VALUES (?, ?, ?, ?, ?, ?)`,
                [saleId, item.product_id, item.product_name, item.quantity, item.price, item.subtotal],
                true
            );
            const saleItemId = saleItemResult.lastInsertRowid;

            // Strictly exclude expired batches (expiry_date < date('now'))
            let availableBatches = dbAll(
                `SELECT id, remaining_quantity
                 FROM batches
                 WHERE product_id = ?
                   AND remaining_quantity > 0
                   AND (expiry_date IS NULL OR expiry_date = '' OR expiry_date >= date('now'))
                 ORDER BY CASE WHEN expiry_date IS NULL OR expiry_date = '' THEN 1 ELSE 0 END, expiry_date ASC, id ASC`,
                [item.product_id]
            );

            // Fallback: only if zero batches of any kind exist for this product (legacy inventory)
            if (availableBatches.length === 0) {
                const anyBatch = dbGet('SELECT id FROM batches WHERE product_id = ? LIMIT 1', [item.product_id]);
                const prod = item.prod;
                const legacyExpired = prod.expiry && prod.expiry < todayIso;
                if (!anyBatch && prod.stock > 0 && !legacyExpired) {
                    const fallbackResult = dbRun(
                        `INSERT INTO batches (product_id, batch_number, purchase_price, sales_price, expiry_date, quantity_purchased, remaining_quantity, invoice_reference)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                        [item.product_id, prod.batch || 'LEGACY', prod.purchase_price || 0, prod.selling_price || 0, prod.expiry || null, prod.stock, prod.stock, 'AUTO-MIGRATED'],
                        true
                    );
                    availableBatches = [{ id: fallbackResult.lastInsertRowid, remaining_quantity: prod.stock }];
                }
            }

            for (const batch of availableBatches) {
                if (remainingToDeduct <= 0) break;

                const deductFromBatch = Math.min(remainingToDeduct, batch.remaining_quantity);

                dbRun(`UPDATE batches SET remaining_quantity = remaining_quantity - ? WHERE id = ?`, [deductFromBatch, batch.id], true);
                dbRun(`INSERT INTO sale_item_batches (sale_item_id, batch_id, quantity) VALUES (?, ?, ?)`, [saleItemId, batch.id, deductFromBatch], true);
                dbRun(`INSERT INTO stock_movements (product_id, batch_id, type, quantity, reference_id, notes) VALUES (?, ?, 'sale', ?, ?, 'Sale to customer')`, [item.product_id, batch.id, -deductFromBatch, saleId], true);

                remainingToDeduct -= deductFromBatch;
            }

            if (remainingToDeduct > 0) {
                try { dbExec('ROLLBACK'); } catch { }
                transactionActive = false;
                return res.status(400).json({ error: `Insufficient non-expired stock for product: ${item.product_name}. Check for expired batches or restock.` });
            }

            const stockResult = dbRun('UPDATE products SET stock = stock - ? WHERE id = ? AND stock >= ?', [item.quantity, item.product_id, item.quantity], true);
            if (stockResult.changes === 0) {
                try { dbExec('ROLLBACK'); } catch { }
                transactionActive = false;
                return res.status(400).json({ error: `Insufficient stock for product: ${item.product_name}` });
            }
        }

        // Log initial payment into ledger if paid immediately and a customer is attached
        if (!isCredit && customer && total > 0) {
            dbRun(`
                INSERT INTO customer_payments (customer_id, amount, method, reference, date)
                VALUES (?, ?, ?, ?, datetime('now'))
            `, [customer.id, total, payment_method || 'cash', `Initial payment for Sale #${saleId}`], true);
        } else if (isCredit && customer && total > 0) {
            dbRun(`UPDATE customers SET balance = ROUND(balance + ?, 2) WHERE id = ?`, [total, customer.id], true);
        }

        // Apply loyalty points changes
        if (customer && (earnedPoints > 0 || parsedPointsRedeemed > 0)) {
            dbRun(`UPDATE customers SET loyalty_points = MAX(0, loyalty_points + ? - ?) WHERE id = ?`, [earnedPoints, parsedPointsRedeemed, customer.id], true);
        }

        dbExec('COMMIT');
        transactionActive = false;
        saveDb();

        const sale = dbGet(`SELECT s.*, c.name as customer_name FROM sales s LEFT JOIN customers c ON s.customer_id = c.id WHERE s.id = ?`, [saleId]);
        const saleItems = dbAll('SELECT * FROM sale_items WHERE sale_id = ?', [saleId]);
        res.json({ ...sale, items: saleItems });
    } catch (err) {
        if (transactionActive) {
            try { dbExec('ROLLBACK'); } catch { }
        }
        res.status(500).json({ error: err.message });
    }
});

// GET /api/sales
router.get('/', (req, res) => {
    try {
        const { from, to, payment_method, customer_id, limit } = req.query;
        let query = `SELECT s.*, c.name as customer_name FROM sales s LEFT JOIN customers c ON s.customer_id = c.id WHERE 1=1`;
        const params = [];

        if (from) { query += ` AND s.date >= ?`; params.push(from); }
        if (to) { query += ` AND s.date <= ?`; params.push(to); }
        if (payment_method) { query += ` AND s.payment_method = ?`; params.push(payment_method); }
        if (customer_id) { query += ` AND s.customer_id = ?`; params.push(parseInt(customer_id, 10)); }
        query += ` ORDER BY s.date DESC, s.id DESC`;

        const parsedLimit = Math.min(500, Math.max(1, parseInt(limit, 10) || 100));
        query += ` LIMIT ?`;
        params.push(parsedLimit);

        const sales = dbAll(query, params);
        res.json(sales);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/sales/today
router.get('/today', (req, res) => {
    try {
        const today = dbGet(`SELECT COUNT(*) as count, COALESCE(SUM(total), 0) as revenue FROM sales WHERE status != 'returned' AND date(date) = date('now')`);
        res.json(today);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/sales/monthly
router.get('/monthly', (req, res) => {
    try {
        const monthly = dbGet(`SELECT COUNT(*) as count, COALESCE(SUM(total), 0) as revenue FROM sales WHERE status != 'returned' AND strftime('%Y-%m', date) = strftime('%Y-%m', 'now')`);
        res.json(monthly);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/sales/:id
router.get('/:id', (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const sale = dbGet(`SELECT s.*, c.name as customer_name FROM sales s LEFT JOIN customers c ON s.customer_id = c.id WHERE s.id = ?`, [id]);
        if (!sale) return res.status(404).json({ error: 'Sale not found' });
        const items = dbAll('SELECT * FROM sale_items WHERE sale_id = ?', [id]);
        res.json({ ...sale, items });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/sales/:id/return
router.post('/:id/return', requireAdmin, (req, res) => {
    let transactionActive = false;
    const saleId = parseInt(req.params.id, 10);

    try {
        dbExec('BEGIN TRANSACTION');
        transactionActive = true;

        const sale = dbGet('SELECT * FROM sales WHERE id = ?', [saleId]);
        if (!sale) {
            dbExec('ROLLBACK');
            transactionActive = false;
            return res.status(404).json({ error: 'Sale not found' });
        }
        if (sale.status === 'returned') {
            dbExec('ROLLBACK');
            transactionActive = false;
            return res.status(400).json({ error: 'Sale is already returned completely' });
        }

        const returnReqs = req.body.items;
        const saleItems = dbAll('SELECT * FROM sale_items WHERE sale_id = ?', [saleId]);

        const returnMap = new Map();
        if (Array.isArray(returnReqs) && returnReqs.length > 0) {
            for (const r of returnReqs) {
                const qty = parseInt(r.quantity, 10);
                if (!Number.isInteger(qty) || qty < 0) {
                    dbExec('ROLLBACK');
                    transactionActive = false;
                    return res.status(400).json({ error: 'Return quantity must be a non-negative integer' });
                }
                returnMap.set(parseInt(r.id, 10), qty);
            }
        } else {
            for (const item of saleItems) returnMap.set(item.id, item.quantity - item.returned_quantity);
        }

        let totalRefund = 0;
        let itemsReturnedCount = 0;

        for (const item of saleItems) {
            const reqQty = Math.min(returnMap.get(item.id) || 0, item.quantity - item.returned_quantity);
            if (reqQty <= 0) continue;

            itemsReturnedCount++;
            totalRefund = round2(totalRefund + item.price * reqQty);

            dbRun('UPDATE products SET stock = stock + ? WHERE id = ?', [reqQty, item.product_id], true);
            dbRun('UPDATE sale_items SET returned_quantity = returned_quantity + ? WHERE id = ?', [reqQty, item.id], true);

            const linkedBatches = dbAll('SELECT * FROM sale_item_batches WHERE sale_item_id = ? ORDER BY id DESC', [item.id]);
            let remainingToRestock = reqQty;

            for (const b of linkedBatches) {
                if (remainingToRestock <= 0) break;
                const canRestockForThisBatch = b.quantity - b.returned_quantity;
                const restockAmt = Math.min(remainingToRestock, canRestockForThisBatch);

                if (restockAmt > 0) {
                    dbRun('UPDATE batches SET remaining_quantity = remaining_quantity + ? WHERE id = ?', [restockAmt, b.batch_id], true);
                    dbRun('UPDATE sale_item_batches SET returned_quantity = returned_quantity + ? WHERE id = ?', [restockAmt, b.id], true);
                    dbRun(`INSERT INTO stock_movements (product_id, batch_id, type, quantity, reference_id, notes) VALUES (?, ?, 'return', ?, ?, 'Sale Returned (Batch Restock)')`, [item.product_id, b.batch_id, restockAmt, saleId], true);
                    remainingToRestock -= restockAmt;
                }
            }

            if (remainingToRestock > 0) {
                dbRun(`INSERT INTO stock_movements (product_id, batch_id, type, quantity, reference_id, notes) VALUES (?, NULL, 'return', ?, ?, 'Sale Returned (Generic legacy stock)')`, [item.product_id, remainingToRestock, saleId], true);
            }
        }

        if (itemsReturnedCount === 0) {
            dbExec('ROLLBACK');
            transactionActive = false;
            return res.status(400).json({ error: 'No items eligible for return based on quantities provided' });
        }

        const effectiveRatio = sale.subtotal > 0 ? (sale.total / sale.subtotal) : 1;
        const actualRefund = round2(totalRefund * effectiveRatio);

        if (sale.payment_method === 'credit' || sale.payment_method === 'unpaid') {
            if (sale.customer_id) {
                dbRun('UPDATE customers SET balance = ROUND(MAX(0, balance - ?), 2) WHERE id = ?', [actualRefund, sale.customer_id], true);
            }
        } else {
            if (sale.customer_id) {
                dbRun(`INSERT INTO customer_payments (customer_id, amount, method, reference, date) VALUES (?, ?, ?, ?, datetime('now'))`, [sale.customer_id, -actualRefund, 'refund', `Refund for Return #${saleId}`], true);
            }
        }

        // Reverse proportional earned loyalty points
        if (sale.customer_id && actualRefund > 0) {
            const settings = dbGet('SELECT amount_for_one_point FROM settings LIMIT 1');
            const amtPerPt = Number(settings?.amount_for_one_point) || 0;
            if (amtPerPt > 0) {
                const pointsToReverse = Math.floor(actualRefund / amtPerPt);
                if (pointsToReverse > 0) {
                    dbRun('UPDATE customers SET loyalty_points = MAX(0, loyalty_points - ?) WHERE id = ?', [pointsToReverse, sale.customer_id], true);
                }
            }
        }

        const updatedItems = dbAll('SELECT quantity, returned_quantity FROM sale_items WHERE sale_id = ?', [saleId]);
        const isFullyReturned = updatedItems.every(i => i.quantity <= i.returned_quantity);
        if (isFullyReturned) {
            dbRun('UPDATE sales SET status = ? WHERE id = ?', ['returned', saleId], true);
        } else {
            dbRun('UPDATE sales SET status = ? WHERE id = ?', ['partial_return', saleId], true);
        }

        dbExec('COMMIT');
        transactionActive = false;
        saveDb();

        res.json({ message: 'Sale successfully returned', sale_id: saleId, refund_amount: actualRefund, is_fully_returned: isFullyReturned });
    } catch (err) {
        if (transactionActive) {
            try { dbExec('ROLLBACK'); } catch { }
        }
        res.status(500).json({ error: err.message });
    }
});

module.exports = router;
