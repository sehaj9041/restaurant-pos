const { Pool } = require('pg');

let dbWrapper;

if (!process.env.DATABASE_URL) {
  console.error('[FATAL ERROR]: DATABASE_URL environment variable is missing! Please configure PostgreSQL on Render.');
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});
pool.on('error', (err) => console.error('[PG POOL] idle client error:', err.message));
// Restaurant runs on IST: CURRENT_TIMESTAMP / CURRENT_DATE / TO_CHAR must use IST, not the DB server's UTC
pool.on('connect', (client) => { client.query("SET TIME ZONE 'Asia/Kolkata'").catch((e) => console.error('[PG] timezone set failed:', e.message)); });

// Convert SQLite ? syntax to PostgreSQL $1, $2, ...
function convertSql(sql) {
  let index = 1;
  return sql.replace(/\?/g, () => `$${index++}`);
}

dbWrapper = {
  all: (sql, params, cb) => {
    if (typeof params === 'function') { cb = params; params = []; }
    pool.query(convertSql(sql), params || [])
      .then(res => cb && cb(null, res.rows))
      .catch(err => cb && cb(err));
  },
  get: (sql, params, cb) => {
    if (typeof params === 'function') { cb = params; params = []; }
    pool.query(convertSql(sql), params || [])
      .then(res => cb && cb(null, res.rows[0]))
      .catch(err => cb && cb(err));
  },
  run: function (sql, params, cb) {
    if (typeof params === 'function') { cb = params; params = []; }
    const isInsert = /insert\s+into/i.test(sql);
    let querySql = convertSql(sql);
    if (isInsert && !/returning/i.test(querySql)) {
      querySql += ' RETURNING id';
    }
    pool.query(querySql, params || [])
      .then(res => {
        const context = {
          lastID: res.rows && res.rows[0] ? res.rows[0].id : null,
          changes: res.rowCount
        };
        if (cb) cb.call(context, null);
      })
      .catch(err => cb && cb(err));
  },
  serialize: (cb) => {
    if (cb) cb();
  }
};

// Create tables and ensure columns exist
pool.query(`
  CREATE TABLE IF NOT EXISTS categories (
    id SERIAL PRIMARY KEY,
    name TEXT UNIQUE NOT NULL
  );
  CREATE TABLE IF NOT EXISTS menu (
    id SERIAL PRIMARY KEY,
    name TEXT UNIQUE NOT NULL,
    category TEXT,
    price NUMERIC,
    stock INTEGER DEFAULT 50,
    image TEXT,
    variations TEXT,
    assigned_addon_groups TEXT,
    is_exempt INTEGER DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS orders (
    id SERIAL PRIMARY KEY,
    order_type TEXT DEFAULT 'Dine-In',
    table_no TEXT,
    customer_name TEXT,
    customer_phone TEXT,
    status TEXT DEFAULT 'COMPLETED',
    payment_mode TEXT,
    subtotal NUMERIC,
    discount NUMERIC DEFAULT 0,
    gst NUMERIC DEFAULT 0,
    total NUMERIC,
    paid_amount NUMERIC DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS order_items (
    id SERIAL PRIMARY KEY,
    order_id INTEGER,
    name TEXT,
    qty INTEGER,
    price NUMERIC,
    notes TEXT
  );
  CREATE TABLE IF NOT EXISTS floor_tables (
    id SERIAL PRIMARY KEY,
    table_no TEXT,
    seats INTEGER,
    x INTEGER,
    y INTEGER
  );
  CREATE TABLE IF NOT EXISTS addon_groups (
    id SERIAL PRIMARY KEY,
    name TEXT,
    min_selection INTEGER DEFAULT 0,
    max_selection INTEGER DEFAULT 5,
    is_mandatory INTEGER DEFAULT 0,
    items TEXT
  );
  CREATE TABLE IF NOT EXISTS variation_masters (
    id SERIAL PRIMARY KEY,
    name TEXT,
    options TEXT
  );
  CREATE TABLE IF NOT EXISTS expenses (
    id SERIAL PRIMARY KEY,
    title TEXT,
    amount NUMERIC,
    payment_mode TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS customers (
    id SERIAL PRIMARY KEY,
    name TEXT,
    phone TEXT UNIQUE,
    due_balance NUMERIC DEFAULT 0,
    total_spent NUMERIC DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS settings (
    id INTEGER PRIMARY KEY,
    restaurant_name TEXT,
    tagline TEXT,
    address TEXT,
    phone TEXT,
    gstin TEXT,
    default_gst NUMERIC,
    admin_pin TEXT
  );
`).then(async () => {
  // Safe column migrations if table already existed without them
  await pool.query(`ALTER TABLE addon_groups ADD COLUMN IF NOT EXISTS is_mandatory INTEGER DEFAULT 0;`).catch(() => {});
  await pool.query(`ALTER TABLE addon_groups ADD COLUMN IF NOT EXISTS min_selection INTEGER DEFAULT 0;`).catch(() => {});
  await pool.query(`ALTER TABLE addon_groups ADD COLUMN IF NOT EXISTS max_selection INTEGER DEFAULT 5;`).catch(() => {});
  await pool.query(`ALTER TABLE addon_groups ADD COLUMN IF NOT EXISTS items TEXT;`).catch(() => {});
  await pool.query(`ALTER TABLE addon_groups ADD COLUMN IF NOT EXISTS source_category TEXT;`).catch(() => {});
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS token_no INTEGER;`).catch(() => {});
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS source TEXT;`).catch(() => {});
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS via_app INTEGER DEFAULT 0;`).catch(() => {});
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS merged_into INTEGER;`).catch(() => {});
  await pool.query(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS done_qty INTEGER DEFAULT 0;`).catch(() => {});
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_split TEXT;`).catch(() => {});
  await pool.query(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS user_note TEXT DEFAULT '';`).catch(() => {});
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_note TEXT DEFAULT '';`).catch(() => {});
  await pool.query(`ALTER TABLE menu ADD COLUMN IF NOT EXISTS included_items TEXT;`).catch(() => {});
  // Token numbers: one atomic counter per day, so two orders placed at the same moment can never get the same token (the old MAX+1 could).
  // The first call of a day continues after the highest token already used today.
  await pool.query(`CREATE TABLE IF NOT EXISTS token_counters (day DATE PRIMARY KEY, last INTEGER NOT NULL);`).catch((e) => console.error('[PG] token_counters:', e.message));
  await pool.query(`CREATE OR REPLACE FUNCTION next_token_no() RETURNS integer AS $$
    INSERT INTO token_counters (day, last) VALUES (CURRENT_DATE, COALESCE((SELECT MAX(token_no) FROM orders WHERE created_at::date = CURRENT_DATE), 0) + 1)
    ON CONFLICT (day) DO UPDATE SET last = token_counters.last + 1 RETURNING last;
  $$ LANGUAGE sql;`).catch((e) => console.error('[PG] next_token_no:', e.message));
  await pool.query(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS pack_flip INTEGER DEFAULT 0;`).catch(() => {});
  await pool.query(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS is_exempt INTEGER DEFAULT 0;`).catch(() => {});
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount_reason TEXT DEFAULT '';`).catch(() => {});
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS is_complimentary INTEGER DEFAULT 0;`).catch(() => {});
  
  await pool.query(`ALTER TABLE menu ADD COLUMN IF NOT EXISTS is_visible INTEGER DEFAULT 1;`).catch(() => {});
  await pool.query(`ALTER TABLE menu ADD COLUMN IF NOT EXISTS sort_order INTEGER DEFAULT 0;`).catch(() => {});
  await pool.query(`ALTER TABLE menu ADD COLUMN IF NOT EXISTS description TEXT;`).catch(() => {});
  await pool.query(`ALTER TABLE menu ADD COLUMN IF NOT EXISTS tags TEXT;`).catch(() => {});
  await pool.query(`ALTER TABLE menu ADD COLUMN IF NOT EXISTS allergens TEXT;`).catch(() => {});
  await pool.query(`ALTER TABLE menu ADD COLUMN IF NOT EXISTS is_featured INTEGER DEFAULT 0;`).catch(() => {});
  await pool.query(`ALTER TABLE menu ADD COLUMN IF NOT EXISTS food_type TEXT;`).catch(() => {});
  await pool.query(`ALTER TABLE menu ADD COLUMN IF NOT EXISTS extra_categories TEXT;`).catch(() => {});
  await pool.query(`CREATE TABLE IF NOT EXISTS customer_profiles (phone TEXT PRIMARY KEY, name TEXT, token TEXT NOT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);`).catch(() => {});
  await pool.query(`ALTER TABLE settings ADD COLUMN IF NOT EXISTS config TEXT;`).catch(() => {});
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMP;`).catch(() => {});
  // KDS timer start: set when the order reaches the KDS (accepted) and again whenever new items are added to a running KOT
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS kds_at TIMESTAMP;`).catch(() => {});
  // POS order waiting for its UPI QR payment: it is saved hidden (status HOLD) with the UPI amount still to come in upi_due, and goes to the KDS only when that is paid (paytmUpi.js applyCollect)
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS upi_due NUMERIC DEFAULT 0;`).catch(() => {});
  // a POS edit (new items on a running order) waiting for its UPI QR payment: the whole edit is kept here and applied when the money is in (paytmUpi.js applyCollect)
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS pending_edit TEXT;`).catch(() => {});
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS pending_edit_due NUMERIC DEFAULT 0;`).catch(() => {});
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS pending_edit_got NUMERIC DEFAULT 0;`).catch(() => {});
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS pending_edit_at TIMESTAMP;`).catch(() => {});
  // kds_seq_at = when the order first reached the KDS (status became RUNNING_TABLE): it decides the order of the KOTs on the KDS.
  // A trigger stamps it (and kds_at) on every move INTO RUNNING_TABLE, whatever route did it (accept, held order placed, assign table, recall...),
  // so an order created earlier but reaching the KDS later no longer jumps ahead of one that arrived before it.
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS kds_seq_at TIMESTAMP;`).catch(() => {});
  await pool.query(`
    CREATE OR REPLACE FUNCTION vf_orders_kds_arrival() RETURNS trigger AS $$
    BEGIN
      IF UPPER(COALESCE(NEW.status, '')) = 'RUNNING_TABLE' AND (TG_OP = 'INSERT' OR UPPER(COALESCE(OLD.status, '')) <> 'RUNNING_TABLE') THEN
        NEW.kds_seq_at := now();
        NEW.kds_at := now();
      END IF;
      RETURN NEW;
    END
    $$ LANGUAGE plpgsql;
    DROP TRIGGER IF EXISTS vf_orders_kds_arrival ON orders;
    CREATE TRIGGER vf_orders_kds_arrival BEFORE INSERT OR UPDATE OF status ON orders FOR EACH ROW EXECUTE PROCEDURE vf_orders_kds_arrival();
  `).catch(e => console.error('KDS arrival trigger setup error:', e.message));
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS ready_at TIMESTAMP;`).catch(() => {});
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS dispatched_at TIMESTAMP;`).catch(() => {});
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_address TEXT;`).catch(() => {});
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_lat NUMERIC;`).catch(() => {});
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS rider_name TEXT;`).catch(() => {});
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS rider_id INTEGER;`).catch(() => {});
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMP;`).catch(() => {});
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS rider_cash_received NUMERIC;`).catch(() => {});
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS rider_cash_change NUMERIC;`).catch(() => {});
  await pool.query(`CREATE TABLE IF NOT EXISTS riders (id SERIAL PRIMARY KEY, name TEXT NOT NULL, phone TEXT DEFAULT '', active BOOLEAN DEFAULT TRUE);`).catch(() => {});
  await pool.query(`ALTER TABLE riders ADD COLUMN IF NOT EXISTS token TEXT;`).catch(() => {});
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_lng NUMERIC;`).catch(() => {});
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancel_reason TEXT;`).catch(() => {});
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMP;`).catch(() => {});
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS split_details TEXT;`).catch(() => {});
  await pool.query(`CREATE TABLE IF NOT EXISTS payment_changes (id SERIAL PRIMARY KEY, order_id INTEGER, old_mode TEXT, new_mode TEXT, old_split TEXT, new_split TEXT, changed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);`).catch(() => {});
  await pool.query(`ALTER TABLE menu ADD COLUMN IF NOT EXISTS send_to_kds INTEGER DEFAULT 1;`).catch(() => {});
  await pool.query(`ALTER TABLE menu ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'available';`).catch(() => {});
  await pool.query(`ALTER TABLE menu ADD COLUMN IF NOT EXISTS created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP;`).catch(() => {});
  await pool.query(`ALTER TABLE menu ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP;`).catch(() => {});
  await pool.query(`ALTER TABLE categories ADD COLUMN IF NOT EXISTS is_visible INTEGER DEFAULT 1;`).catch(() => {});
  await pool.query(`ALTER TABLE categories ADD COLUMN IF NOT EXISTS sort_order INTEGER DEFAULT 0;`).catch(() => {});
  await pool.query(`ALTER TABLE addon_groups ADD COLUMN IF NOT EXISTS sort_order INTEGER DEFAULT 0;`).catch(() => {});
  await pool.query(`ALTER TABLE variation_masters ADD COLUMN IF NOT EXISTS sort_order INTEGER DEFAULT 0;`).catch(() => {});
  await pool.query(`ALTER TABLE categories ADD COLUMN IF NOT EXISTS image TEXT;`).catch(() => {});
  await pool.query(`ALTER TABLE categories ADD COLUMN IF NOT EXISTS out_of_stock INTEGER DEFAULT 0;`).catch(() => {});

  // Upsells, inventory and recipes (populated by the Excel import)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS upsells (
      id SERIAL PRIMARY KEY,
      item_name TEXT NOT NULL,
      upsell_type TEXT DEFAULT 'cross_sell',
      suggested_item TEXT,
      suggested_category TEXT,
      label TEXT,
      sort_order INTEGER DEFAULT 0,
      is_active INTEGER DEFAULT 1,
      as_addon INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS kiosk_suggestions (
      id SERIAL PRIMARY KEY,
      item_name TEXT UNIQUE NOT NULL,
      sort_order INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS units (
      id SERIAL PRIMARY KEY,
      name TEXT UNIQUE NOT NULL,
      abbreviation TEXT,
      unit_type TEXT
    );
    CREATE TABLE IF NOT EXISTS ingredients (
      id SERIAL PRIMARY KEY,
      name TEXT UNIQUE NOT NULL,
      unit TEXT,
      unit_abbr TEXT,
      cost_per_unit NUMERIC DEFAULT 0,
      stock NUMERIC DEFAULT 0,
      reorder_level NUMERIC,
      ingredient_group TEXT,
      supplier TEXT
    );
    CREATE TABLE IF NOT EXISTS suppliers (
      id SERIAL PRIMARY KEY,
      name TEXT UNIQUE NOT NULL,
      contact_person TEXT,
      phone TEXT,
      email TEXT,
      address TEXT,
      gstin TEXT,
      payment_terms_days INTEGER DEFAULT 0,
      notes TEXT,
      is_active INTEGER DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS supplier_catalog (
      id SERIAL PRIMARY KEY,
      supplier TEXT,
      ingredient TEXT,
      purchase_unit TEXT,
      unit_abbr TEXT,
      unit_cost NUMERIC DEFAULT 0,
      pack_size NUMERIC DEFAULT 0,
      lead_time_days INTEGER DEFAULT 0,
      min_order_qty NUMERIC DEFAULT 0,
      is_active INTEGER DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS recipes (
      id SERIAL PRIMARY KEY,
      item_name TEXT UNIQUE NOT NULL,
      recipe_name TEXT,
      portion_size TEXT,
      yield_qty NUMERIC DEFAULT 1,
      prep_time INTEGER DEFAULT 0,
      cook_time INTEGER DEFAULT 0,
      prep_notes TEXT
    );
    CREATE TABLE IF NOT EXISTS recipe_ingredients (
      id SERIAL PRIMARY KEY,
      item_name TEXT NOT NULL,
      ingredient TEXT NOT NULL,
      quantity NUMERIC DEFAULT 0,
      unit TEXT,
      unit_abbr TEXT,
      wastage_pct NUMERIC DEFAULT 0,
      line_order INTEGER DEFAULT 0,
      notes TEXT
    );
  `).catch(err => console.error('Inventory table setup error:', err.message));
  // Cross-sell rules from the Excel import stay inert; only rules switched on as add-on (default for rules made in Admin > Upsells) show as add-ons
  await pool.query(`ALTER TABLE upsells ADD COLUMN IF NOT EXISTS as_addon INTEGER DEFAULT 0;`).catch(() => {});

  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS menu_name_idx ON menu (name);`).catch(() => {});
  console.log('Postgres Cloud DB tables ready.');

  // Seed defaults only on a brand-new database. Re-seeding on every deploy/restart brought back
  // items and categories the owner had deleted and overwrote their price/image edits.
  const seeded = await pool.query("SELECT (SELECT COUNT(*) FROM menu) AS m, (SELECT COUNT(*) FROM categories) AS c");
  if (Number(seeded.rows[0].m) > 0 || Number(seeded.rows[0].c) > 0) {
    console.log('Existing menu found - skipping default seed.');
    return;
  }

  // 1. Seed Categories
  const categoriesList = [
    "Garlic Bread's", "New Launch", "Burger Value Meals", "Burgers", 
    "Wrap Value Meals", "Wraps", "Shakes & Drinks", "Mocktails", 
    "Desserts'", "French Fries", "Spring Roll", "Ice Cream's", 
    "Limited Time Offers", "Momos", "Paneer Fingers", "Pasta", 
    "Pizzas", "Sandwich", "Add-ons"
  ];
  for (const cat of categoriesList) {
    await pool.query("INSERT INTO categories (name) VALUES ($1) ON CONFLICT (name) DO NOTHING", [cat]);
  }

  // 2. Force-Seed All 141 Menu Items without count restriction
  const fullMenuSeeding = [
    ['Butter Jalapeno Garlic Bread', 'Garlic Bread\'s', 199, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/d7dcc67aa96b4fea99107c4c5cc18d58.webp'],
    ['Butter Mushroom Garlic Bread', 'Garlic Bread\'s', 199, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/456d78c4ea2b478d8d6658123fe82504.webp'],
    ['Butter&Cheese Garlic Bread', 'Garlic Bread\'s', 199, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/61e184d2041649bdbd765afa218cab8e.webp'],
    ['Crispy Veggie Finger(8 Piece)', 'New Launch', 109, 50, 'https://cdn.tadkatech.in/menu/vishal_foodiez/Crispy%20Veggie%20Finger%20%288%20Piece%29.webp?v=20260706'],
    ['VF Pizza Puff', 'New Launch', 44, 0, 'https://cdn.tadkatech.in/menu/vishal_foodiez/VF%20Pizza%20Puff.webp?v=20260706'],
    ['VF Pizza Puff(Meal)', 'New Launch', 94, 50, 'https://cdn.tadkatech.in/menu/vishal_foodiez/VF%20Pizza%20Puff%28Meal%29.webp?v=20260706'],
    ['Cheese Corn Roll(4 Rolls)', 'New Launch', 129, 50, 'https://cdn.tadkatech.in/menu/vishal_foodiez/Cheese%20Corn%20Roll%284%20Rolls%29.webp?v=20260706'],
    ['Hara Bhara Kabab(8 Piece)', 'New Launch', 109, 50, 'https://cdn.tadkatech.in/menu/vishal_foodiez/Hara%20Bhara%20Kabab%288%20Piece%29.webp?v=20260706'],
    ['Miraj Potato Chips(Cream And Onion)150 Gram', 'New Launch', 75, 50, 'https://cdn.tadkatech.in/menu/vishal_foodiez/Miraj%20Potato%20Chips%28Cream%20And%20Onion%29150%20Gram.webp?v=20260706'],
    ['Miraj Potato Chips(Mirch Masala)150 Gram', 'New Launch', 75, 50, 'https://cdn.tadkatech.in/menu/vishal_foodiez/Miraj%20Potato%20Chips%28Mirch%20Masala%29150%20Gram.webp?v=20260706'],
    ['Miraj Potato Chips(Plain Salted)150 Gram', 'New Launch', 75, 50, 'https://cdn.tadkatech.in/menu/vishal_foodiez/Miraj%20Potato%20Chips%28Plain%20Salted%29150%20Gram.webp?v=20260706'],
    ['Crispy Veg Burger + Fries + Cold Drink', 'Burger Value Meals', 159, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/159.webp'],
    ['Aloo Tikki Burger + Fries + Cold Drink', 'Burger Value Meals', 139, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/139.webp'],
    ['Paneer Makhani Burger + Fries + Cold Drink', 'Burger Value Meals', 199, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/199.webp'],
    ['Maharaja Veg Burger + Fries + Cold Drink', 'Burger Value Meals', 229, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/229.webp'],
    ['Tandoori Paneer Burger + Fries + Cold Drink', 'Burger Value Meals', 209, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/209.webp'],
    ['Double Decker Veg Burger + Fries + Cold Drink', 'Burger Value Meals', 219, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/219.webp'],
    ['Cheesy Corn Burger + Fries + Cold Drink', 'Burger Value Meals', 179, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/179.webp'],
    ['Mexican Salsa Burger + Fries + Cold Drink', 'Burger Value Meals', 189, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/189.webp'],
    ['Peri Peri Veg Burger + Fries + Cold Drink', 'Burger Value Meals', 169, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/169.webp'],
    ['Veg Supreme Burger + Fries + Cold Drink', 'Burger Value Meals', 199, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/199.webp'],
    ['Mushroom Crunch Burger + Fries + Cold Drink', 'Burger Value Meals', 209, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/209.webp'],
    ['Spicy Veggie Burger + Fries + Cold Drink', 'Burger Value Meals', 179, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/179.webp'],
    ['Loaded Cheese Burger + Fries + Cold Drink', 'Burger Value Meals', 219, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/219.webp'],
    ['Crunchy Aloo Patty Burger + Fries + Cold Drink', 'Burger Value Meals', 149, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/149.webp'],
    ['Smoky BBQ Burger + Fries + Cold Drink', 'Burger Value Meals', 189, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/189.webp'],
    ['Herb Chilli Burger + Fries + Cold Drink', 'Burger Value Meals', 179, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/179.webp'],
    ['Crispy Veg Burger', 'Burgers', 70, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/70.webp'],
    ['Aloo Tikki Burger', 'Burgers', 60, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/60.webp'],
    ['Paneer Makhani Burger', 'Burgers', 110, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/110.webp'],
    ['Maharaja Veg Burger', 'Burgers', 130, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/130.webp'],
    ['Tandoori Paneer Burger', 'Burgers', 120, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/120.webp'],
    ['Double Decker Veg Burger', 'Burgers', 125, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/125.webp'],
    ['Cheesy Corn Burger', 'Burgers', 95, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/95.webp'],
    ['Mexican Salsa Burger', 'Burgers', 105, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/105.webp'],
    ['Peri Peri Veg Burger', 'Burgers', 85, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/85.webp'],
    ['Veg Supreme Burger', 'Burgers', 115, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/115.webp'],
    ['Mushroom Crunch Burger', 'Burgers', 120, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/120.webp'],
    ['Spicy Veggie Burger', 'Burgers', 95, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/95.webp'],
    ['Loaded Cheese Burger', 'Burgers', 125, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/125.webp'],
    ['Crunchy Aloo Patty Burger', 'Burgers', 75, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/75.webp'],
    ['Smoky BBQ Burger', 'Burgers', 105, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/105.webp'],
    ['Herb Chilli Burger', 'Burgers', 95, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/95.webp'],
    ['Classic Veg Burger', 'Burgers', 65, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/65.webp'],
    ['Paneer Tikka Wrap + Fries + Cold Drink', 'Wrap Value Meals', 189, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/189.webp'],
    ['Crispy Veg Wrap + Fries + Cold Drink', 'Wrap Value Meals', 159, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/159.webp'],
    ['Mexican Veg Wrap + Fries + Cold Drink', 'Wrap Value Meals', 169, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/169.webp'],
    ['Cheesy Corn Wrap + Fries + Cold Drink', 'Wrap Value Meals', 179, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/179.webp'],
    ['Spicy Paneer Wrap + Fries + Cold Drink', 'Wrap Value Meals', 199, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/199.webp'],
    ['Tandoori Aloo Wrap + Fries + Cold Drink', 'Wrap Value Meals', 149, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/149.webp'],
    ['Paneer Tikka Wrap', 'Wraps', 110, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/110.webp'],
    ['Crispy Veg Wrap', 'Wraps', 85, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/85.webp'],
    ['Mexican Veg Wrap', 'Wraps', 95, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/95.webp'],
    ['Cheesy Corn Wrap', 'Wraps', 100, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/100.webp'],
    ['Spicy Paneer Wrap', 'Wraps', 115, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/115.webp'],
    ['Tandoori Aloo Wrap', 'Wraps', 75, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/75.webp'],
    ['Cold Coffee', 'Shakes & Drinks', 80, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/80.webp'],
    ['Chocolate Shake', 'Shakes & Drinks', 90, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/90.webp'],
    ['Oreo Shake', 'Shakes & Drinks', 100, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/100.webp'],
    ['Kitkat Shake', 'Shakes & Drinks', 110, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/110.webp'],
    ['Strawberry Shake', 'Shakes & Drinks', 85, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/85.webp'],
    ['Vanilla Shake', 'Shakes & Drinks', 80, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/80.webp'],
    ['Butterscotch Shake', 'Shakes & Drinks', 95, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/95.webp'],
    ['Mango Shake', 'Shakes & Drinks', 90, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/90.webp'],
    ['Black Current Shake', 'Shakes & Drinks', 110, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/110.webp'],
    ['Brownie Shake', 'Shakes & Drinks', 120, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/120.webp'],
    ['Cold Coffee with Ice Cream', 'Shakes & Drinks', 100, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/100.webp'],
    ['Pineapple Shake', 'Shakes & Drinks', 85, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/85.webp'],
    ['Banana Caramel Shake', 'Shakes & Drinks', 95, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/95.webp'],
    ['Hazelnut Coffee', 'Shakes & Drinks', 110, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/110.webp'],
    ['Caramel Cold Coffee', 'Shakes & Drinks', 105, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/105.webp'],
    ['Badam Milk Shake', 'Shakes & Drinks', 90, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/90.webp'],
    ['Rose Milk', 'Shakes & Drinks', 75, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/75.webp'],
    ['Thandai Shake', 'Shakes & Drinks', 100, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/100.webp'],
    ['Papaya Shake', 'Shakes & Drinks', 85, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/85.webp'],
    ['Muskmelon Shake', 'Shakes & Drinks', 85, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/85.webp'],
    ['Pista Shake', 'Shakes & Drinks', 95, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/95.webp'],
    ['Kiwi Shake', 'Shakes & Drinks', 100, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/100.webp'],
    ['Green Apple Mocktail', 'Mocktails', 90, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/90.webp'],
    ['Blue Lagoon', 'Mocktails', 90, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/90.webp'],
    ['Virgin Mojito', 'Mocktails', 85, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/85.webp'],
    ['Choco Lava Cake', 'Desserts\'', 90, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/90.webp'],
    ['Sizzling Brownie with Ice Cream', 'Desserts\'', 140, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/140.webp'],
    ['Chocolate Walnut Brownie', 'Desserts\'', 80, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/80.webp'],
    ['Classic Salted Fries', 'French Fries', 80, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/80.webp'],
    ['Peri Peri Fries', 'French Fries', 95, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/95.webp'],
    ['Cheese Loaded Fries', 'French Fries', 130, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/130.webp'],
    ['Veg Spring Roll', 'Spring Roll', 110, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/110.webp'],
    ['Paneer Spring Roll', 'Spring Roll', 130, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/130.webp'],
    ['Vanilla Ice Cream Scoop', 'Ice Cream\'s', 50, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/50.webp'],
    ['Chocolate Ice Cream Scoop', 'Ice Cream\'s', 60, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/60.webp'],
    ['Butterscotch Ice Cream Scoop', 'Ice Cream\'s', 65, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/65.webp'],
    ['Special Veg Burger Combo', 'Limited Time Offers', 199, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/199.webp'],
    ['Family Pizza Feast Offer', 'Limited Time Offers', 499, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/499.webp'],
    ['Steamed Veg Momos (8 Pcs)', 'Momos', 90, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/90.webp'],
    ['Crispy Paneer Fingers (6 Pcs)', 'Paneer Fingers', 150, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/150.webp'],
    ['Spicy Peri Peri Paneer Fingers', 'Paneer Fingers', 165, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/165.webp'],
    ['White Sauce Pasta', 'Pasta', 160, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/160.webp'],
    ['Red Sauce Pasta', 'Pasta', 150, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/150.webp'],
    ['Mixed Sauce Pasta', 'Pasta', 170, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/170.webp'],
    ['Cheese Garlic Pasta', 'Pasta', 180, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/180.webp'],
    ['Mushroom White Sauce Pasta', 'Pasta', 190, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/190.webp'],
    ['Margherita Pizza', 'Pizzas', 140, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/140.webp'],
    ['Farmhouse Special Pizza', 'Pizzas', 220, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/220.webp'],
    ['Paneer Tikka Pizza', 'Pizzas', 240, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/240.webp'],
    ['Corn & Cheese Pizza', 'Pizzas', 180, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/180.webp'],
    ['Veg Supreme Pizza', 'Pizzas', 260, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/260.webp'],
    ['Spicy Mexican Pizza', 'Pizzas', 230, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/230.webp'],
    ['Veg Grilled Sandwich', 'Sandwich', 90, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/90.webp'],
    ['Paneer Tikka Sandwich', 'Sandwich', 120, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/120.webp'],
    ['Corn & Cheese Sandwich', 'Sandwich', 105, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/105.webp'],
    ['Bombay Masala Sandwich', 'Sandwich', 95, 50, 'https://cdn.tadkatech.in/restaurants/vishal_foodiez/menu/95.webp'],
    ['Extra Cheese Add-on', 'Add-ons', 30, 50, ''],
    ['Extra Mayo', 'Add-ons', 15, 50, ''],
    ['Extra Jalapeno', 'Add-ons', 20, 50, ''],
    ['Extra Olives', 'Add-ons', 25, 50, ''],
    ['Extra Paneer Patty', 'Add-ons', 40, 50, ''],
    ['Extra Veg Patty', 'Add-ons', 30, 50, ''],
    ['Extra Mushroom', 'Add-ons', 35, 50, ''],
    ['Extra Sweet Corn', 'Add-ons', 20, 50, ''],
    ['Extra Peri Peri Masala', 'Add-ons', 10, 50, ''],
    ['Extra Schezwan Sauce', 'Add-ons', 15, 50, ''],
    ['Extra Tandoori Mayo', 'Add-ons', 15, 50, ''],
    ['Extra Mint Mayo', 'Add-ons', 15, 50, ''],
    ['Extra Thousand Island', 'Add-ons', 15, 50, ''],
    ['Extra Barbecue Sauce', 'Add-ons', 20, 50, ''],
    ['Extra Honey Mustard', 'Add-ons', 20, 50, ''],
    ['Extra Oregano Seasoning', 'Add-ons', 5, 50, ''],
    ['Extra Chilli Flakes', 'Add-ons', 5, 50, ''],
    ['Extra Tomato Ketchup', 'Add-ons', 5, 50, ''],
    ['Extra Butter', 'Add-ons', 20, 50, ''],
    ['Extra Chocolate Syrup', 'Add-ons', 25, 50, ''],
    ['Extra Caramel Syrup', 'Add-ons', 25, 50, ''],
    ['Extra Vanilla Ice Cream Scoop', 'Add-ons', 35, 50, ''],
    ['Extra Whipped Cream', 'Add-ons', 30, 50, ''],
    ['Whole Wheat Bun', 'Add-ons', 15, 50, ''],
    ['Without Capsicum', 'Add-ons', 0, 50, ''],
    ['Without Mayonnaise', 'Add-ons', 0, 50, ''],
    ['Without Onion', 'Add-ons', 0, 50, ''],
    ['Without Toast', 'Add-ons', 0, 50, '']
  ];

  for (const item of fullMenuSeeding) {
    await pool.query(
      `INSERT INTO menu (name, category, price, stock, image) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (name) DO UPDATE SET category = EXCLUDED.category, price = EXCLUDED.price, stock = EXCLUDED.stock, image = EXCLUDED.image`,
      item
    );
  }
  console.log('Seeded default menu (fresh database).');

}).catch(err => {
  console.error('Database initialization error:', err);
});

module.exports = dbWrapper;
