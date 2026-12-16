'use strict';

// Load local environment variables before opening the database or reading seed credentials.
const fs = require('fs');
const path = require('path');
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (match && !process.env[match[1]]) process.env[match[1]] = match[2].replace(/^['\"]|['\"]$/g, '');
  }
}

const { db, transaction } = require('./database');
const { hashPassword } = require('./auth');

const categories = [
  ['الفواكه', 'Fruits', 'fruits', '🍊', '/images/category-fruits.jpg'],
  ['الخضر', 'Légumes', 'vegetables', '🥬', '/images/category-vegetables.jpg'],
  ['الحليب والأجبان', 'Produits laitiers', 'dairy', '🥛', '/images/category-dairy.jpg'],
  ['الخبز والحلويات', 'Boulangerie', 'bakery', '🥖', '/images/category-bakery.jpg'],
  ['المواد الغذائية', 'Épicerie', 'pantry', '🫙', '/images/category-pantry.jpg'],
  ['اللحوم والدواجن', 'Viandes', 'meat', '🍗', '/images/category-meat.jpg'],
  ['المشروبات', 'Boissons', 'drinks', '🧃', '/images/category-drinks.jpg']
];

const products = [
  // name_ar, name_fr, category, price, cost, stock, unit, barcode, expiry
  ['برتقال مغربي طازج', 'Oranges marocaines', 'fruits', 12, 8, 45, 'kg', '6110000000011', null],
  ['فراولة طازجة', 'Fraises fraîches', 'fruits', 35, 25, 18, 'box', '6110000000028', '2026-12-12'],
  ['عنب أخضر', 'Raisin blanc', 'fruits', 22, 15, 26, 'kg', '6110000000035', null],
  ['أفوكادو', 'Avocat', 'fruits', 9, 5.5, 60, 'piece', '6110000000042', null],
  ['موز', 'Bananes', 'fruits', 14, 9, 38, 'kg', '6110000000059', null],
  ['طماطم مصبرة', 'Tomates locales', 'vegetables', 10, 6, 52, 'kg', '6110000000066', null],
  ['بطاطس', 'Pommes de terre', 'vegetables', 8, 5, 80, 'kg', '6110000000073', null],
  ['جزر', 'Carottes', 'vegetables', 7, 4, 34, 'kg', '6110000000080', null],
  ['كوسة', 'Courgettes', 'vegetables', 11, 7, 24, 'kg', '6110000000097', null],
  ['فلفل حلو', 'Poivrons', 'vegetables', 16, 10, 16, 'kg', '6110000000103', null],
  ['حليب طازج 1 لتر', 'Lait frais 1L', 'dairy', 9, 6, 42, 'liter', '6110000000110', '2026-12-15'],
  ['زبادي طبيعي 4 حبات', 'Yaourt nature x4', 'dairy', 15, 10, 28, 'box', '6110000000127', '2026-12-20'],
  ['بيض طازج 12 حبة', 'Œufs frais x12', 'dairy', 18, 13, 20, 'box', '6110000000134', '2027-01-10'],
  ['جبن أببيض 200غ', 'Fromage blanc 200g', 'dairy', 14, 9, 25, 'piece', '6110000000141', '2026-12-18'],
  ['خبز الدار', 'Pain maison', 'bakery', 5, 2.5, 30, 'piece', '6110000000158', null],
  ['باغيت فرنسي', 'Baguette', 'bakery', 6, 3, 24, 'piece', '6110000000165', null],
  ['كرواسون بالزبدة', 'Croissant au beurre', 'bakery', 8, 4.5, 18, 'piece', '6110000000172', null],
  ['زيت الزيتون البكر 1ل', 'Huile d’olive 1L', 'pantry', 95, 72, 14, 'liter', '6110000000189', '2027-06-01'],
  ['أرز كامل الحبة 1كغ', 'Riz complet 1kg', 'pantry', 24, 17, 35, 'box', '6110000000196', '2027-03-01'],
  ['معكرونة 500غ', 'Pâtes 500g', 'pantry', 9, 5.5, 48, 'box', '6110000000202', '2027-04-01'],
  ['عدس أحمر 1كغ', 'Lentilles rouges 1kg', 'pantry', 21, 14, 31, 'box', '6110000000219', '2027-02-01'],
  ['طماطم مصبرة 400غ', 'Tomates pelées 400g', 'pantry', 8, 5, 55, 'piece', '6110000000226', '2027-05-01'],
  ['سكر 1كغ', 'Sucre 1kg', 'pantry', 13, 9, 40, 'box', '6110000000233', '2027-01-01'],
  ['دجاج طازج', 'Poulet frais', 'meat', 48, 38, 12, 'kg', '6110000000240', '2026-12-09'],
  ['لحم بقري مفروم', 'Bœuf haché', 'meat', 85, 70, 8, 'kg', '6110000000257', '2026-12-09'],
  ['ماء معدني 6×1.5ل', 'Eau minérale 6x1.5L', 'drinks', 30, 22, 36, 'box', '6110000000264', '2027-08-01'],
  ['عصير برتقال 1ل', 'Jus d’orange 1L', 'drinks', 18, 12, 22, 'liter', '6110000000271', '2026-12-28'],
  ['شاي أخضر 100كيس', 'Thé vert x100', 'drinks', 32, 23, 27, 'box', '6110000000288', '2027-07-01'],
  ['قهوة عربية 250غ', 'Café arabe 250g', 'drinks', 55, 42, 19, 'box', '6110000000295', '2027-05-01'],
  ['تمر المجهول 500غ', 'Dattes Majhoul 500g', 'pantry', 65, 48, 4, 'box', '6110000000301', '2027-01-15']
];

function requiredSeedPassword(name) {
  const value = process.env[name];
  if (typeof value !== 'string' || value.length < 12 || value.length > 256 || value.startsWith('replace-with-')) {
    throw new Error(`${name} must be set to a unique password between 12 and 256 characters before seeding`);
  }
  return value;
}

function seed() {
  if (process.env.SEED_DEMO !== 'true') {
    // Safe default: categories only — no users, products or sample sales.
    // Create the real admin with: npm run create-admin
    const insertCat = db.prepare(`INSERT OR IGNORE INTO categories (name_ar,name_fr,slug,icon,sort_order,image)
      VALUES (?,?,?,?,?,?)`);
    categories.forEach((c, i) => insertCat.run(c[0], c[1], c[2], c[3], i, c[4]));
    console.log('Seed complete (categories only). Set SEED_DEMO=true for demo data, or run npm run create-admin.');
    return;
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('SEED_DEMO=true is refused in production');
  }
  const existing = db.prepare('SELECT COUNT(*) AS count FROM products').get().count;
  if (existing > 0) {
    console.log('Database already contains products; seed skipped.');
    return;
  }

  const adminPassword = requiredSeedPassword('ADMIN_PASSWORD');
  const customerPassword = requiredSeedPassword('CUSTOMER_PASSWORD');
  const staffPassword = requiredSeedPassword('STAFF_PASSWORD');
  if (new Set([adminPassword, customerPassword, staffPassword]).size !== 3) {
    throw new Error('ADMIN_PASSWORD, CUSTOMER_PASSWORD, and STAFF_PASSWORD must all be different');
  }

  transaction(() => {
    const user = db.prepare(`INSERT INTO users (name,email,phone,password_hash,role,address,email_verified_at)
      VALUES (?,?,?,?,?,?,datetime('now'))`).run('مدير AZA MARKET', 'admin@azamarket.ma', '0612345678', hashPassword(adminPassword), 'admin', 'الدار البيضاء، المغرب');
    db.prepare(`INSERT INTO users (name,email,phone,password_hash,role,address,email_verified_at)
      VALUES (?,?,?,?,?,?,datetime('now'))`).run('عميل تجريبي', 'customer@example.com', '0623456789', hashPassword(customerPassword), 'customer', 'مراكش، حي النخيل');
    db.prepare(`INSERT INTO users (name,email,phone,password_hash,role,email_verified_at)
      VALUES (?,?,?,?,?,datetime('now'))`).run('موظف التحضير', 'staff@azamarket.ma', '0634567890', hashPassword(staffPassword), 'staff');

    const catIds = {};
    const insertCat = db.prepare(`INSERT INTO categories (name_ar,name_fr,slug,icon,sort_order,image)
      VALUES (?,?,?,?,?,?)`);
    categories.forEach((c, i) => {
      const info = insertCat.run(c[0], c[1], c[2], c[3], i, c[4]);
      catIds[c[2]] = info.lastInsertRowid;
    });

    const insertProduct = db.prepare(`INSERT INTO products
      (sku,barcode,name_ar,name_fr,category_id,image,purchase_price,selling_price,stock,reserved,unit,low_stock_threshold,expiry_date,description)
      VALUES (?,?,?,?,?,?,?,?,?,0,?,?,?,?)`);
    const movement = db.prepare(`INSERT INTO stock_movements
      (product_id,type,quantity,stock_after,reserved_after,reference_type,note)
      VALUES (?, 'adjustment', ?, ?, 0, 'seed', 'رصيد افتتاحي')`);
    products.forEach((p, i) => {
      const info = insertProduct.run(
        `AZA-P${String(i + 1).padStart(4, '0')}`, p[7], p[0], p[1], catIds[p[2]], categories.find(c => c[2] === p[2])[4],
        p[4], p[3], p[5], p[6], p[6] === 'kg' ? 5 : 6, p[8], `${p[0]} — منتج طازج ومختار بعناية من AZA MARKET.`
      );
      movement.run(info.lastInsertRowid, p[5], p[5]);
    });

    const suppliers = [
      ['مورد الخضر والفواكه', '0655555555', 'سوق الجملة مراكش', 1200],
      ['شركة الألبان المغربية', '0666666666', 'الدار البيضاء', 850],
      ['مورد المواد الغذائية', '0677777777', 'الدار البيضاء', 2300]
    ];
    suppliers.forEach(s => db.prepare('INSERT INTO suppliers (name,phone,address,balance) VALUES (?,?,?,?)').run(...s));

    const expenses = [
      ['إيجار المحل', 6500, 'rent', '2026-12-01'],
      ['فاتورة الكهرباء', 780, 'utilities', '2026-12-03'],
      ['أجور الموظفين', 9000, 'salaries', '2026-12-01'],
      ['نقل البضاعة', 350, 'transport', '2026-12-05']
    ];
    expenses.forEach(e => db.prepare('INSERT INTO expenses (title,amount,category,expense_date) VALUES (?,?,?,?)').run(...e));

    const sale = db.prepare(`INSERT INTO sales (receipt_number,subtotal,total,paid,change_amount,cost_total,gross_profit,payment_method)
      VALUES (?,?,?,?,?,?,?, 'cash')`).run('REC-20261201', 179, 179, 200, 21, 115.5, 63.5);
    const sampleItems = [
      [1, 2, 12, 8], [6, 3, 10, 6], [15, 4, 5, 2.5], [26, 2, 30, 22], [20, 5, 9, 5.5]
    ];
    sampleItems.forEach(([pid, qty, price, cost]) => {
      const product = db.prepare('SELECT name_ar,unit FROM products WHERE id=?').get(pid);
      db.prepare(`INSERT INTO sale_items (sale_id,product_id,name_snapshot,unit_snapshot,quantity,unit_price,unit_cost,line_total,line_cost)
        VALUES (?,?,?,?,?,?,?,?,?)`).run(sale.lastInsertRowid, pid, product.name_ar, product.unit, qty, price, cost, qty * price, qty * cost);
    });

    console.log(`Seed complete. Admin account: admin@azamarket.ma (user id ${user.lastInsertRowid}). Passwords were read from environment variables and were not printed.`);
  });
}

try { seed(); } finally { db.close(); }
