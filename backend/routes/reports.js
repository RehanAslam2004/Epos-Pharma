const express = require('express');
const { dbGet, dbAll } = require('../database');

const router = express.Router();

// GET /api/reports/sales
router.get('/sales', (req, res) => {
    try {
        const { period, from, to } = req.query;
        let dateFilter = '';
        const params = [];

        if (from && to) { dateFilter = `AND date(s.date) BETWEEN ? AND ?`; params.push(from, to); }
        else if (period === 'today') dateFilter = `AND date(s.date) = date('now')`;
        else if (period === 'week') dateFilter = `AND date(s.date) >= date('now', '-7 days')`;
        else if (period === 'month') dateFilter = `AND strftime('%Y-%m', s.date) = strftime('%Y-%m', 'now')`;
        else if (period === 'year') dateFilter = `AND strftime('%Y', s.date) = strftime('%Y', 'now')`;

        const activeFilter = `AND s.status != 'returned'`;

        const summary = dbGet(`SELECT COUNT(*) as total_sales, COALESCE(SUM(s.total), 0) as total_revenue, COALESCE(AVG(s.total), 0) as avg_sale, COALESCE(SUM(s.discount), 0) as total_discount FROM sales s WHERE 1=1 ${activeFilter} ${dateFilter}`, params);
        const dailyData = dbAll(`SELECT date(s.date) as day, COUNT(*) as sales, COALESCE(SUM(s.total), 0) as revenue, COALESCE(SUM(s.discount), 0) as discount, (COALESCE(SUM(s.total), 0) / COUNT(*)) as avg_sale FROM sales s WHERE 1=1 ${activeFilter} ${dateFilter} GROUP BY date(s.date) ORDER BY day ASC`, params);
        const topProducts = dbAll(`SELECT si.product_name, SUM(si.quantity - si.returned_quantity) as total_qty, SUM((si.quantity - si.returned_quantity) * si.price) as total_revenue FROM sale_items si JOIN sales s ON si.sale_id = s.id WHERE 1=1 ${activeFilter} ${dateFilter} GROUP BY si.product_id HAVING total_qty > 0 ORDER BY total_revenue DESC LIMIT 10`, params);

        res.json({ summary, dailyData, topProducts });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/reports/inventory
router.get('/inventory', (req, res) => {
    try {
        const lowStock = dbAll('SELECT * FROM products WHERE is_active = 1 AND stock <= 10 ORDER BY stock ASC');
        const expired = dbAll(`SELECT p.*, b.id as batch_id, b.batch_number as batch, b.expiry_date as expiry, b.remaining_quantity as stock FROM batches b JOIN products p ON b.product_id = p.id WHERE p.is_active = 1 AND b.remaining_quantity > 0 AND b.expiry_date IS NOT NULL AND b.expiry_date != '' AND b.expiry_date < date('now') ORDER BY b.expiry_date ASC`);
        const expiringSoon = dbAll(`SELECT p.*, b.id as batch_id, b.batch_number as batch, b.expiry_date as expiry, b.remaining_quantity as stock FROM batches b JOIN products p ON b.product_id = p.id WHERE p.is_active = 1 AND b.remaining_quantity > 0 AND b.expiry_date IS NOT NULL AND b.expiry_date != '' AND b.expiry_date BETWEEN date('now') AND date('now', '+30 days') ORDER BY b.expiry_date ASC`);
        const totalValue = dbGet('SELECT COALESCE(SUM(stock * purchase_price), 0) as cost_value, COALESCE(SUM(stock * selling_price), 0) as sell_value FROM products WHERE is_active = 1');
        const categoryBreakdown = dbAll('SELECT category, COUNT(*) as count, SUM(stock) as total_stock FROM products WHERE is_active = 1 GROUP BY category ORDER BY count DESC');
        res.json({ lowStock, expired, expiringSoon, totalValue, categoryBreakdown });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/reports/customers
router.get('/customers', (req, res) => {
    try {
        const topCustomers = dbAll(`SELECT c.id, c.name, c.phone, c.type, COUNT(CASE WHEN s.status != 'returned' THEN s.id END) as purchase_count, COALESCE(SUM(CASE WHEN s.status != 'returned' THEN s.total ELSE 0 END), 0) as total_spent FROM customers c LEFT JOIN sales s ON c.id = s.customer_id GROUP BY c.id ORDER BY total_spent DESC LIMIT 20`);
        const typeBreakdown = dbAll('SELECT type, COUNT(*) as count FROM customers GROUP BY type');
        res.json({ topCustomers, typeBreakdown });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/reports/suppliers
router.get('/suppliers', (req, res) => {
    try {
        const supplierStats = dbAll(`SELECT s.id, s.name, s.company, s.phone, COUNT(CASE WHEN p.is_active = 1 THEN p.id END) as product_count, COALESCE(SUM(CASE WHEN p.is_active = 1 THEN p.stock * p.purchase_price ELSE 0 END), 0) as total_investment FROM suppliers s LEFT JOIN products p ON s.id = p.supplier_id GROUP BY s.id ORDER BY total_investment DESC`);
        res.json({ supplierStats });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/reports/payments
router.get('/payments', (req, res) => {
    try {
        const { from, to } = req.query;
        let dateFilter = '';
        const params = [];
        if (from && to) { dateFilter = `AND date(date) BETWEEN ? AND ?`; params.push(from, to); }
        const paymentBreakdown = dbAll(`SELECT payment_method, COUNT(*) as count, COALESCE(SUM(total), 0) as total FROM sales WHERE status != 'returned' ${dateFilter} GROUP BY payment_method ORDER BY total DESC`, params);
        res.json({ paymentBreakdown });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/reports/dashboard
router.get('/dashboard', (req, res) => {
    try {
        const todaySales = dbGet(`SELECT COUNT(*) as count, COALESCE(SUM(total), 0) as revenue FROM sales WHERE status != 'returned' AND date(date) = date('now')`);
        const monthRevenue = dbGet(`SELECT COALESCE(SUM(total), 0) as revenue FROM sales WHERE status != 'returned' AND strftime('%Y-%m', date) = strftime('%Y-%m', 'now')`);
        const monthCogs = dbGet(`
            SELECT COALESCE(SUM((sib.quantity - sib.returned_quantity) * b.purchase_price), 0) as cogs
            FROM sale_item_batches sib
            JOIN sale_items si ON sib.sale_item_id = si.id
            JOIN sales s ON si.sale_id = s.id
            JOIN batches b ON sib.batch_id = b.id
            WHERE s.status != 'returned' AND strftime('%Y-%m', s.date) = strftime('%Y-%m', 'now')
        `);
        const monthExpenses = dbGet(`SELECT COALESCE(SUM(amount), 0) as expenses FROM expenses WHERE strftime('%Y-%m', date) = strftime('%Y-%m', 'now')`);
        const lowStockCount = dbGet('SELECT COUNT(*) as count FROM products WHERE is_active = 1 AND stock <= 10');
        const expiringSoonCount = dbGet("SELECT COUNT(*) as count FROM batches b JOIN products p ON b.product_id = p.id WHERE p.is_active = 1 AND b.remaining_quantity > 0 AND b.expiry_date IS NOT NULL AND b.expiry_date != '' AND b.expiry_date BETWEEN date('now') AND date('now', '+60 days')");
        const newCustomers = dbGet("SELECT COUNT(*) as count FROM customers WHERE strftime('%Y-%m', created_at) = strftime('%Y-%m', 'now')");
        const totalProducts = dbGet('SELECT COUNT(*) as count FROM products WHERE is_active = 1');
        const totalCustomers = dbGet('SELECT COUNT(*) as count FROM customers');
        const weeklySales = dbAll(`SELECT date(date) as day, COUNT(*) as sales, COALESCE(SUM(total), 0) as revenue, COALESCE(SUM(discount), 0) as discount, (COALESCE(SUM(total), 0) / COUNT(*)) as avg_sale FROM sales WHERE status != 'returned' AND date(date) >= date('now', '-7 days') GROUP BY date(date) ORDER BY day ASC`);
        const topProducts = dbAll(`SELECT si.product_name, SUM(si.quantity - si.returned_quantity) as qty FROM sale_items si JOIN sales s ON si.sale_id = s.id WHERE s.status != 'returned' AND date(s.date) >= date('now', '-30 days') GROUP BY si.product_id HAVING qty > 0 ORDER BY qty DESC LIMIT 5`);
        const recentSales = dbAll(`SELECT s.id, s.total, s.payment_method, s.status, s.date, c.name as customer_name FROM sales s LEFT JOIN customers c ON s.customer_id = c.id ORDER BY s.date DESC, s.id DESC LIMIT 5`);

        const lastBackup = dbGet('SELECT date FROM backups ORDER BY date DESC LIMIT 1');
        let daysSinceBackup = 999;
        if (lastBackup && lastBackup.date) {
            const diffTime = Math.abs(new Date() - new Date(lastBackup.date));
            daysSinceBackup = Math.floor(diffTime / (1000 * 60 * 60 * 24));
        }

        const rev = monthRevenue.revenue || 0;
        const cogs = monthCogs.cogs || 0;
        const exp = monthExpenses.expenses || 0;

        res.json({
            todaySales: todaySales.count, todayRevenue: todaySales.revenue,
            monthRevenue: rev, monthCogs: cogs, monthExpenses: exp,
            monthNetProfit: Math.round((rev - cogs - exp) * 100) / 100,
            lowStockCount: lowStockCount.count, expiringSoonCount: expiringSoonCount.count,
            newCustomers: newCustomers.count, totalProducts: totalProducts.count,
            totalCustomers: totalCustomers.count, weeklySales, topProducts, recentSales,
            daysSinceBackup,
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/reports/stock-movements
router.get('/stock-movements', (req, res) => {
    try {
        const { product_id } = req.query;
        const limit = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 50));
        const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);

        let query = `
            SELECT sm.*, p.name as product_name, b.batch_number
            FROM stock_movements sm
            JOIN products p ON sm.product_id = p.id
            LEFT JOIN batches b ON sm.batch_id = b.id
            WHERE 1=1
        `;
        const params = [];

        if (product_id) {
            query += ` AND sm.product_id = ?`;
            params.push(parseInt(product_id, 10));
        }

        query += ` ORDER BY sm.created_at DESC, sm.id DESC LIMIT ? OFFSET ?`;
        params.push(limit, offset);

        const movements = dbAll(query, params);
        res.json(movements);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

module.exports = router;
