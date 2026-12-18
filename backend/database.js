const initSqlJs = require('sql.js');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');

let db = null;
let SQL = null;

function getDbPath() {
  if (process.env.EPOS_DB_PATH) return process.env.EPOS_DB_PATH;
  try {
    const { app } = require('electron');
    return path.join(app.getPath('userData'), 'database.sqlite');
  } catch {
    return path.join(__dirname, '..', 'database', 'database.sqlite');
  }
}

function saveDb() {
  if (!db) return;
  const data = db.export();
  const buffer = Buffer.from(data);
  const dbPath = getDbPath();
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${dbPath}.tmp`;
  fs.writeFileSync(tmpPath, buffer);
  fs.renameSync(tmpPath, dbPath);
}

// Auto-save every 30 seconds
let saveInterval = null;
function startAutoSave() {
  if (saveInterval) return;
  saveInterval = setInterval(() => { try { saveDb(); } catch { } }, 30000);
}

async function initSQL() {
  if (!SQL) {
    SQL = await initSqlJs();
  }
  return SQL;
}

async function getDatabase() {
  if (db) return db;

  const SqlJs = await initSQL();
  const dbPath = getDbPath();
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  if (fs.existsSync(dbPath)) {
    const fileBuffer = fs.readFileSync(dbPath);
    db = new SqlJs.Database(fileBuffer);
  } else {
    db = new SqlJs.Database();
  }

  db.run('PRAGMA foreign_keys = ON');

  // Perform integrity check
  try {
    const check = db.exec('PRAGMA integrity_check')[0];
    if (check && check.values && check.values[0] && check.values[0][0] !== 'ok') {
      console.error('DATABASE CORRUPTION DETECTED:', check.values[0][0]);
      // In a more robust system, we would trigger an automatic restore here.
    } else {
      console.log('Database integrity check passed.');
    }
  } catch (err) {
    console.error('Failed to run integrity check:', err);
  }

  initializeDatabase();
  saveDb();
  startAutoSave();
  return db;
}

// Wrapper helpers that mimic better-sqlite3 API for easier route usage
function dbRun(sql, params = [], skipSave = false) {
  db.run(sql, params);
  const changes = db.getRowsModified(); // MUST capture before any other SQL
  const lastId = db.exec("SELECT last_insert_rowid()")[0]?.values[0]?.[0] || 0;
  if (!skipSave) saveDb();
  return { lastInsertRowid: lastId, changes };
}

function dbGet(sql, params = []) {
  const stmt = db.prepare(sql);
  stmt.bind(params);
  let row = null;
  if (stmt.step()) {
    const cols = stmt.getColumnNames();
    const vals = stmt.get();
    row = {};
    cols.forEach((c, i) => { row[c] = vals[i]; });
  }
  stmt.free();
  return row;
}

function dbAll(sql, params = []) {
  const stmt = db.prepare(sql);
  stmt.bind(params);
  const rows = [];
  while (stmt.step()) {
    const cols = stmt.getColumnNames();
    const vals = stmt.get();
    const row = {};
    cols.forEach((c, i) => { row[c] = vals[i]; });
    rows.push(row);
  }
  stmt.free();
  return rows;
}

function dbExec(sql) {
  db.run(sql);
}

function initializeDatabase() {
  // Users table
  dbExec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      full_name TEXT DEFAULT '',
      role TEXT DEFAULT 'staff',
      session_token TEXT,
      last_login TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    )
  `);

  // Products table
  dbExec(`
    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      brand TEXT DEFAULT '',
      batch TEXT DEFAULT '',
      expiry TEXT,
      purchase_price REAL DEFAULT 0,
      selling_price REAL DEFAULT 0,
      stock INTEGER DEFAULT 0,
      barcode TEXT UNIQUE,
      supplier_id INTEGER,
      category TEXT DEFAULT 'General',
      description TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE SET NULL
    )
  `);

  // Customers table
  dbExec(`
    CREATE TABLE IF NOT EXISTS customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      phone TEXT DEFAULT '',
      email TEXT DEFAULT '',
      address TEXT DEFAULT '',
      type TEXT DEFAULT 'walk-in',
      balance REAL DEFAULT 0,
      loyalty_points INTEGER DEFAULT 0,
      notes TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    )
  `);

  // Suppliers table
  dbExec(`
    CREATE TABLE IF NOT EXISTS suppliers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      phone TEXT DEFAULT '',
      email TEXT DEFAULT '',
      address TEXT DEFAULT '',
      company TEXT DEFAULT '',
      ntn TEXT DEFAULT '',
      balance REAL DEFAULT 0,
      notes TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    )
  `);

  // Purchases table
  dbExec(`
    CREATE TABLE IF NOT EXISTS purchases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_number TEXT NOT NULL UNIQUE,
      supplier_id INTEGER NOT NULL,
      total_amount REAL DEFAULT 0,
      paid_amount REAL DEFAULT 0,
      status TEXT DEFAULT 'unpaid',
      payment_method TEXT DEFAULT 'credit',
      date TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE RESTRICT
    )
  `);

  // Purchase Items table (Legacy)
  dbExec(`
    CREATE TABLE IF NOT EXISTS purchase_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      purchase_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      quantity INTEGER DEFAULT 1,
      remaining_quantity INTEGER DEFAULT 1,
      purchase_price REAL DEFAULT 0,
      batch TEXT DEFAULT '',
      expiry TEXT,
      FOREIGN KEY (purchase_id) REFERENCES purchases(id) ON DELETE CASCADE,
      FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE RESTRICT
    )
  `);

  // Batches table (The real inventory engine)
  dbExec(`
    CREATE TABLE IF NOT EXISTS batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL,
      batch_number TEXT DEFAULT '',
      supplier_id INTEGER,
      purchase_price REAL DEFAULT 0,
      mrp REAL DEFAULT 0,
      sales_price REAL DEFAULT 0,
      discount_price REAL DEFAULT 0,
      manufacturing_date TEXT,
      expiry_date TEXT,
      quantity_purchased INTEGER DEFAULT 0,
      remaining_quantity INTEGER DEFAULT 0,
      invoice_reference TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE,
      FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE SET NULL
    )
  `);

  // Stock movements (Immutable Audit Trail)
  dbExec(`
    CREATE TABLE IF NOT EXISTS stock_movements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL,
      batch_id INTEGER,
      type TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      reference_id INTEGER,
      notes TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE,
      FOREIGN KEY (batch_id) REFERENCES batches(id) ON DELETE SET NULL
    )
  `);

  // Supplier Payments table
  dbExec(`
    CREATE TABLE IF NOT EXISTS supplier_payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      supplier_id INTEGER NOT NULL,
      amount REAL NOT NULL,
      method TEXT DEFAULT 'cash',
      reference TEXT DEFAULT '',
      date TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE CASCADE
    )
  `);

  // Sales table
  dbExec(`
    CREATE TABLE IF NOT EXISTS sales (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER,
      subtotal REAL DEFAULT 0,
      discount REAL DEFAULT 0,
      tax REAL DEFAULT 0,
      total REAL DEFAULT 0,
      paid_amount REAL DEFAULT 0,
      payment_method TEXT DEFAULT 'cash',
      payment_details TEXT DEFAULT '',
      status TEXT DEFAULT 'completed',
      notes TEXT DEFAULT '',
      date TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE SET NULL
    )
  `);

  // Customer Payments table
  dbExec(`
    CREATE TABLE IF NOT EXISTS customer_payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL,
      amount REAL NOT NULL,
      method TEXT DEFAULT 'cash',
      reference TEXT DEFAULT '',
      date TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
    )
  `);

  // Sale items table
  dbExec(`
    CREATE TABLE IF NOT EXISTS sale_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sale_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      product_name TEXT NOT NULL,
      quantity INTEGER DEFAULT 1,
      price REAL DEFAULT 0,
      subtotal REAL DEFAULT 0,
      returned_quantity INTEGER DEFAULT 0,
      FOREIGN KEY (sale_id) REFERENCES sales(id) ON DELETE CASCADE,
      FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE SET NULL
    )
  `);

  // Sale item batches (linking table for exact FIFO COGS deductions)
  dbExec(`
    CREATE TABLE IF NOT EXISTS sale_item_batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sale_item_id INTEGER NOT NULL,
      batch_id INTEGER NOT NULL,
      quantity INTEGER NOT NULL,
      returned_quantity INTEGER DEFAULT 0,
      FOREIGN KEY (sale_item_id) REFERENCES sale_items(id) ON DELETE CASCADE,
      FOREIGN KEY (batch_id) REFERENCES batches(id) ON DELETE RESTRICT
    )
  `);

  // Expenses table
  dbExec(`
    CREATE TABLE IF NOT EXISTS expenses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT DEFAULT (datetime('now')),
      category TEXT NOT NULL,
      amount REAL NOT NULL,
      reference TEXT DEFAULT '',
      notes TEXT DEFAULT ''
    )
  `);

  // Trial & License table
  dbExec(`
    CREATE TABLE IF NOT EXISTS trial_license (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      trial_start TEXT,
      trial_end TEXT,
      license_key TEXT,
      activation_date TEXT,
      machine_id TEXT,
      is_licensed INTEGER DEFAULT 0
    )
  `);

  // Settings table
  dbExec(`
    CREATE TABLE IF NOT EXISTS settings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pharmacy_name TEXT DEFAULT 'EPOS Pharma',
      logo_path TEXT DEFAULT '',
      phone TEXT DEFAULT '',
      address TEXT DEFAULT '',
      email TEXT DEFAULT '',
      payment_methods TEXT DEFAULT '["cash","jazzcash","easypaisa","card"]',
      theme TEXT DEFAULT 'green',
      currency TEXT DEFAULT 'PKR',
      tax_rate REAL DEFAULT 0,
      invoice_type TEXT DEFAULT 'A6',
      printer_interface TEXT DEFAULT '',
      expense_categories TEXT DEFAULT '["Rent", "Electricity", "Salaries", "Supplies", "Other"]',
      amount_for_one_point REAL DEFAULT 0,
      loyalty_discount_per_point REAL DEFAULT 0
    )
  `);

  // Backups table
  dbExec(`
    CREATE TABLE IF NOT EXISTS backups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      backup_file TEXT NOT NULL,
      size INTEGER DEFAULT 0,
      notes TEXT DEFAULT '',
      date TEXT DEFAULT (datetime('now'))
    )
  `);

  // Auto-seeding of admin, settings, and trial removed for Setup Wizard.

  // Seed walk-in customer
  const walkInExists = dbGet("SELECT id FROM customers WHERE name = ?", ['Walk-in Customer']);
  if (!walkInExists) {
    dbRun('INSERT INTO customers (name, type) VALUES (?, ?)', ['Walk-in Customer', 'walk-in']);
  }

  // --- Backward Compatibility Schema Migrations ---
  // Ensure 'remaining_quantity' tracking exists on legacy purchase_items for FIFO execution
  try {
    const pInfo = dbAll("PRAGMA table_info(purchase_items)");
    if (!pInfo.some(c => c.name === 'remaining_quantity')) {
      dbExec(`ALTER TABLE purchase_items ADD COLUMN remaining_quantity INTEGER DEFAULT 0`);
      // For historical data, assume everything bought in the past has all of its quantity remaining 
      // relative to its batch (unless we re-compute the entire world which is dangerous on live Prod).
      dbExec(`UPDATE purchase_items SET remaining_quantity = quantity`);
    }
  } catch (e) {
    console.error("Migration error adding remaining_quantity:", e);
  }

  // Ensure 'balance' tracking on customers
  try {
    const pInfo = dbAll("PRAGMA table_info(customers)");
    if (!pInfo.some(c => c.name === 'balance')) {
      dbExec(`ALTER TABLE customers ADD COLUMN balance REAL DEFAULT 0`);
    }
  } catch (e) { console.error("Migration error adding balance to customers:", e); }

  // Ensure 'paid_amount' tracking on sales
  try {
    const pInfo = dbAll("PRAGMA table_info(sales)");
    if (!pInfo.some(c => c.name === 'paid_amount')) {
      dbExec(`ALTER TABLE sales ADD COLUMN paid_amount REAL DEFAULT 0`);
      // Update historical sales to be fully paid to not mess up balances
      dbExec(`UPDATE sales SET paid_amount = total, status = 'paid'`);
    }
  } catch (e) { console.error("Migration error adding paid_amount to sales:", e); }

  // --- Advanced Pharmacy Capabilities Migrations ---
  // Products table additions (generic names, controlled drugs, etc)
  try {
    const pInfo = dbAll("PRAGMA table_info(products)");
    const cols = pInfo.map(c => c.name);
    if (!cols.includes('generic_name')) dbExec(`ALTER TABLE products ADD COLUMN generic_name TEXT DEFAULT ''`);
    if (!cols.includes('strength')) dbExec(`ALTER TABLE products ADD COLUMN strength TEXT DEFAULT ''`);
    if (!cols.includes('form')) dbExec(`ALTER TABLE products ADD COLUMN form TEXT DEFAULT ''`);
    if (!cols.includes('pack_size')) dbExec(`ALTER TABLE products ADD COLUMN pack_size TEXT DEFAULT ''`);
    if (!cols.includes('variant')) dbExec(`ALTER TABLE products ADD COLUMN variant TEXT DEFAULT ''`);
    if (!cols.includes('unit')) dbExec(`ALTER TABLE products ADD COLUMN unit TEXT DEFAULT ''`);
    if (!cols.includes('location')) dbExec(`ALTER TABLE products ADD COLUMN location TEXT DEFAULT ''`);
    if (!cols.includes('is_prescription_required')) dbExec(`ALTER TABLE products ADD COLUMN is_prescription_required INTEGER DEFAULT 0`);
    if (!cols.includes('is_narcotic')) dbExec(`ALTER TABLE products ADD COLUMN is_narcotic INTEGER DEFAULT 0`);
    if (!cols.includes('tax_percentage')) dbExec(`ALTER TABLE products ADD COLUMN tax_percentage REAL DEFAULT 0`);
    if (!cols.includes('min_selling_price')) dbExec(`ALTER TABLE products ADD COLUMN min_selling_price REAL DEFAULT 0`);
    if (!cols.includes('allow_below_mrp')) dbExec(`ALTER TABLE products ADD COLUMN allow_below_mrp INTEGER DEFAULT 1`);
  } catch (e) { console.error("Migration error adding advanced product columns:", e); }

  // Customers table additions (CNIC for narcotics)
  try {
    const pInfo = dbAll("PRAGMA table_info(customers)");
    if (!pInfo.some(c => c.name === 'cnic')) {
      dbExec(`ALTER TABLE customers ADD COLUMN cnic TEXT DEFAULT ''`);
    }
  } catch (e) { console.error("Migration error adding cnic to customers:", e); }

  // Sales table additions (prescription/doctor info)
  try {
    const pInfo = dbAll("PRAGMA table_info(sales)");
    const cols = pInfo.map(c => c.name);
    if (!cols.includes('prescription_image')) dbExec(`ALTER TABLE sales ADD COLUMN prescription_image TEXT DEFAULT ''`);
    if (!cols.includes('doctor_name')) dbExec(`ALTER TABLE sales ADD COLUMN doctor_name TEXT DEFAULT ''`);
    if (!cols.includes('patient_name')) dbExec(`ALTER TABLE sales ADD COLUMN patient_name TEXT DEFAULT ''`);
    if (!cols.includes('patient_contact')) dbExec(`ALTER TABLE sales ADD COLUMN patient_contact TEXT DEFAULT ''`);
  } catch (e) { console.error("Migration error adding advanced fields to sales:", e); }

  // Extend sale_item_batches with batch_id to point to batches table and drop legacy purchase_item_id
  try {
    let pInfo = dbAll("PRAGMA table_info(sale_item_batches)");
    let cols = pInfo.map(c => c.name);
    if (!cols.includes('batch_id')) {
      dbExec(`ALTER TABLE sale_item_batches ADD COLUMN batch_id INTEGER`);
      if (cols.includes('purchase_item_id')) {
        dbExec(`UPDATE sale_item_batches SET batch_id = purchase_item_id`);
      }
      // Re-read schema after ALTER
      pInfo = dbAll("PRAGMA table_info(sale_item_batches)");
      cols = pInfo.map(c => c.name);
    }
    // Drop legacy purchase_item_id by recreating the table (only if the column still exists)
    if (cols.includes('purchase_item_id')) {
      const hasReturned = cols.includes('returned_quantity');
      dbExec(`
        CREATE TABLE sale_item_batches_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          sale_item_id INTEGER NOT NULL,
          batch_id INTEGER NOT NULL,
          quantity INTEGER NOT NULL,
          returned_quantity INTEGER DEFAULT 0,
          FOREIGN KEY (sale_item_id) REFERENCES sale_items(id) ON DELETE CASCADE,
          FOREIGN KEY (batch_id) REFERENCES batches(id) ON DELETE RESTRICT
        )
      `);
      dbExec(`
        INSERT INTO sale_item_batches_new (id, sale_item_id, batch_id, quantity, returned_quantity)
        SELECT id, sale_item_id, batch_id, quantity, ${hasReturned ? 'returned_quantity' : '0'}
        FROM sale_item_batches
      `);
      dbExec(`DROP TABLE sale_item_batches`);
      dbExec(`ALTER TABLE sale_item_batches_new RENAME TO sale_item_batches`);
    }
  } catch (e) { console.error("Migration error fixing sale_item_batches schema:", e); }

  // Ensure invoice tracking and expense categories on settings
  try {
    const pInfo = dbAll("PRAGMA table_info(settings)");
    const cols = pInfo.map(c => c.name);
    if (!cols.includes('invoice_type')) dbExec(`ALTER TABLE settings ADD COLUMN invoice_type TEXT DEFAULT 'A6'`);
    if (!cols.includes('printer_interface')) dbExec(`ALTER TABLE settings ADD COLUMN printer_interface TEXT DEFAULT ''`);
    if (!cols.includes('expense_categories')) dbExec(`ALTER TABLE settings ADD COLUMN expense_categories TEXT DEFAULT '["Rent", "Electricity", "Salaries", "Supplies", "Other"]'`);
    if (!cols.includes('amount_for_one_point')) dbExec(`ALTER TABLE settings ADD COLUMN amount_for_one_point REAL DEFAULT 0`);
    if (!cols.includes('loyalty_discount_per_point')) dbExec(`ALTER TABLE settings ADD COLUMN loyalty_discount_per_point REAL DEFAULT 0`);
  } catch (e) { console.error("Migration error adding printer settings:", e); }

  // Ensure loyalty points on customers
  try {
    const pInfo = dbAll("PRAGMA table_info(customers)");
    const cols = pInfo.map(c => c.name);
    if (!cols.includes('loyalty_points')) dbExec(`ALTER TABLE customers ADD COLUMN loyalty_points INTEGER DEFAULT 0`);
  } catch (e) { console.error("Migration error adding loyalty points:", e); }

  // Ensure returned_quantity on sale_items
  try {
    const pInfo = dbAll("PRAGMA table_info(sale_items)");
    const cols = pInfo.map(c => c.name);
    if (!cols.includes('returned_quantity')) dbExec(`ALTER TABLE sale_items ADD COLUMN returned_quantity INTEGER DEFAULT 0`);
  } catch (e) { console.error("Migration error adding returned_quantity:", e); }

  // Ensure returned_quantity on sale_item_batches
  try {
    const pInfo = dbAll("PRAGMA table_info(sale_item_batches)");
    const cols = pInfo.map(c => c.name);
    if (!cols.includes('returned_quantity')) dbExec(`ALTER TABLE sale_item_batches ADD COLUMN returned_quantity INTEGER DEFAULT 0`);
  } catch (e) { console.error("Migration error adding returned_quantity to sale_item_batches:", e); }

  // Migrate legacy purchase_items to batches (Initial Seed)
  try {
    const batchCountData = dbAll("SELECT COUNT(*) as c FROM batches");
    const batchCount = batchCountData[0].c;
    if (batchCount === 0) {
      dbExec(`
        INSERT INTO batches (id, product_id, batch_number, purchase_price, sales_price, expiry_date, quantity_purchased, remaining_quantity, created_at)
        SELECT pi.id, pi.product_id, pi.batch, pi.purchase_price, p.selling_price, pi.expiry, pi.quantity, MAX(0, pi.remaining_quantity), p.created_at
        FROM purchase_items pi
        JOIN products p ON p.id = pi.product_id
      `);
      dbExec(`
        INSERT INTO stock_movements (product_id, batch_id, type, quantity, reference_id, notes)
        SELECT product_id, id, 'adjustment', remaining_quantity, id, 'Initial migration from legacy purchase_items'
        FROM batches
        WHERE remaining_quantity > 0
      `);
    }
  } catch (e) { console.error("Migration error moving purchase_items to batches:", e); }

  // Ensure session_expires_at on users
  try {
    const uInfo = dbAll("PRAGMA table_info(users)");
    if (!uInfo.some(c => c.name === 'session_expires_at')) {
      dbExec(`ALTER TABLE users ADD COLUMN session_expires_at TEXT`);
    }
  } catch (e) { console.error("Migration error adding session_expires_at:", e); }

  // Ensure is_active on products for safe soft-delete
  try {
    const prodInfo = dbAll("PRAGMA table_info(products)");
    if (!prodInfo.some(c => c.name === 'is_active')) {
      dbExec(`ALTER TABLE products ADD COLUMN is_active INTEGER DEFAULT 1`);
    }
  } catch (e) { console.error("Migration error adding is_active to products:", e); }

  // --- Indexes for High Performance ---
  dbExec(`CREATE INDEX IF NOT EXISTS idx_products_name ON products(name)`);
  dbExec(`CREATE INDEX IF NOT EXISTS idx_products_barcode ON products(barcode)`);
  dbExec(`CREATE INDEX IF NOT EXISTS idx_sales_date ON sales(date)`);
  dbExec(`CREATE INDEX IF NOT EXISTS idx_sales_customer_id ON sales(customer_id)`);
  dbExec(`CREATE INDEX IF NOT EXISTS idx_customers_name ON customers(name)`);
  dbExec(`CREATE INDEX IF NOT EXISTS idx_batches_product_expiry ON batches(product_id, expiry_date)`);
  dbExec(`CREATE INDEX IF NOT EXISTS idx_sale_items_sale_id ON sale_items(sale_id)`);
  dbExec(`CREATE INDEX IF NOT EXISTS idx_sale_item_batches_sale_item_id ON sale_item_batches(sale_item_id)`);
  dbExec(`CREATE INDEX IF NOT EXISTS idx_stock_movements_product_date ON stock_movements(product_id, created_at)`);
  dbExec(`CREATE INDEX IF NOT EXISTS idx_expenses_date ON expenses(date)`);
}

function closeDatabase() {
  if (saveInterval) { clearInterval(saveInterval); saveInterval = null; }
  if (db) { saveDb(); db.close(); db = null; }
}

module.exports = { getDatabase, closeDatabase, getDbPath, dbRun, dbGet, dbAll, dbExec, saveDb };
