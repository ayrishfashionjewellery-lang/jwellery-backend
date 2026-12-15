/**
 * Isolated catalogue for the non-production jewellery_dev database.
 * Refuses ayra_production. Replaces only records whose public id starts with "lab-".
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, writeFileSync } from 'node:fs';

import mongoose from 'mongoose';

import { createDatabase } from '../src/config/database.js';
import { loadEnv } from '../src/config/env.js';
import { AuthSession } from '../src/models/AuthSession.js';
import { Category } from '../src/models/Category.js';
import { CheckoutQuote } from '../src/models/CheckoutQuote.js';
import { CommerceOrder } from '../src/models/CommerceOrder.js';
import { CommerceReceipt } from '../src/models/CommerceReceipt.js';
import { CustomerCommerce } from '../src/models/CustomerCommerce.js';
import { Inventory } from '../src/models/Inventory.js';
import { PaymentEvent } from '../src/models/PaymentEvent.js';
import { Product } from '../src/models/Product.js';
import { ProductVariant } from '../src/models/ProductVariant.js';
import { StockAdjustment } from '../src/models/StockAdjustment.js';
import { Collection } from '../src/models/Collection.js';
import { User } from '../src/models/User.js';
import { adminAccountKey } from '../src/services/auth/adminIdentity.js';
import { hashPassword } from '../src/services/auth/password.js';
import { catalogueControlCollection } from '../src/services/catalogue/writeStorage.js';

const MEDIA = 'https://jwellery-frontend-azure.vercel.app';
const CREDENTIALS_PATH = '/tmp/ayrish-lab-credentials.json';

const images = {
  rings: `${MEDIA}/assets/rings-B9VIsD7O.webp`,
  earrings: `${MEDIA}/assets/earrings-CdkYacrp.webp`,
  necklaces: `${MEDIA}/assets/necklaces-C5FcvFm5.webp`,
  bracelets: `${MEDIA}/assets/bracelets-RjkzlxyQ.webp`,
};

const catalogue = [
  {
    publicId: 'lab-contoured-ring',
    slug: 'lab-contoured-ring',
    name: 'Lab Contoured Ring',
    category: 'rings',
    subcategory: 'solitaire',
    image: images.rings,
    alt: 'Gold-tone contoured ring used only in the local test catalogue',
    variants: [
      { key: 'gold-6', finish: 'Gold', size: '6', pricePaise: 249900, saleEnabled: true, stock: 8 },
      { key: 'gold-7', finish: 'Gold', size: '7', pricePaise: 259900, saleEnabled: true, stock: 4 },
      { key: 'silver-7', finish: 'Silver', size: '7', pricePaise: 219900, saleEnabled: true, stock: 0 },
      { key: 'gold-8', finish: 'Gold', size: '8', pricePaise: 269900, saleEnabled: false, stock: 5 },
    ],
  },
  {
    publicId: 'lab-stud-earrings',
    slug: 'lab-stud-earrings',
    name: 'Lab Stud Earrings',
    category: 'earrings',
    subcategory: 'stud',
    image: images.earrings,
    alt: 'Stud earrings used only in the local test catalogue',
    variants: [
      { key: 'polished', finish: 'Polished gold', size: 'Pair', pricePaise: 189900, saleEnabled: true, stock: 12 },
      { key: 'matte', finish: 'Matte gold', size: 'Pair', pricePaise: 199900, saleEnabled: true, stock: 0 },
    ],
  },
  {
    publicId: 'lab-pendant-necklace',
    slug: 'lab-pendant-necklace',
    name: 'Lab Pendant Necklace',
    category: 'necklaces',
    subcategory: 'pendant',
    image: images.necklaces,
    alt: 'Pendant necklace used only in the local test catalogue',
    variants: [
      { key: '45', finish: 'Gold', size: '45 cm', pricePaise: 329900, saleEnabled: true, stock: 6 },
      { key: '50', finish: 'Gold', size: '50 cm', pricePaise: 349900, saleEnabled: true, stock: 3 },
      { key: '45-rhodium', finish: 'Rhodium', size: '45 cm', pricePaise: 339900, saleEnabled: false, stock: 2 },
    ],
  },
  {
    publicId: 'lab-chain-bracelet',
    slug: 'lab-chain-bracelet',
    name: 'Lab Chain Bracelet',
    category: 'bracelets',
    subcategory: 'chain',
    image: images.bracelets,
    alt: 'Chain bracelet used only in the local test catalogue',
    variants: [
      { key: 'small', finish: 'Gold', size: 'Small', pricePaise: 159900, saleEnabled: true, stock: 10 },
      { key: 'medium', finish: 'Gold', size: 'Medium', pricePaise: 169900, saleEnabled: true, stock: 2 },
      { key: 'large', finish: 'Silver', size: 'Large', pricePaise: 149900, saleEnabled: false, stock: 0 },
    ],
  },
];

async function upsertCategory(slug, name, parentId = null) {
  const existing = await Category.findOne({ slug, parentId }).select('_id').lean();
  if (existing) return existing._id;
  const created = await Category.create({ slug, name, parentId, status: 'active' });
  return created._id;
}

async function replaceLabProduct(spec, categoryId, subcategoryId) {
  const previous = await Product.findOne({ publicId: spec.publicId }).select('_id').lean();
  if (previous) {
    const variants = await ProductVariant.find({ productId: previous._id }).select('_id').lean();
    const variantIds = variants.map((row) => row._id);
    await Inventory.deleteMany({ variantId: { $in: variantIds } });
    await ProductVariant.deleteMany({ productId: previous._id });
    await Product.deleteOne({ _id: previous._id });
  }
  const product = await Product.create({
    publicId: spec.publicId,
    slug: spec.slug,
    name: spec.name,
    description: `${spec.name} exists only in the non-production test catalogue.`,
    categoryId,
    subcategoryId,
    status: 'active',
    publishedAt: new Date(),
    demonstration: false,
    images: [{ url: spec.image, alt: spec.alt, role: 'primary' }],
  });
  for (const variant of spec.variants) {
    const row = await ProductVariant.create({
      publicId: `${spec.publicId}-${variant.key}`,
      productId: product._id,
      sku: `LAB-${spec.publicId.slice(4)}-${variant.key}`.toUpperCase().replace(/[^A-Z0-9._-]/g, '').slice(0, 64),
      options: { finish: variant.finish, size: variant.size },
      pricePaise: variant.pricePaise,
      currency: 'INR',
      saleEnabled: variant.saleEnabled,
      status: 'active',
    });
    await Inventory.create({
      variantId: row._id,
      availableStock: variant.stock,
      reservedStock: 0,
    });
  }
}

const config = loadEnv(process.env);
if (config.isProduction || config.database.dbName === 'ayra_production') {
  console.error('Refusing to seed a production database');
  process.exit(2);
}

const database = createDatabase({
  ...config.database,
  logger: { info() {}, warn() {}, error() {} },
});
await database.connect();

const hello = await mongoose.connection.db.admin().command({ hello: 1 });
for (const Model of [
  User,
  AuthSession,
  Category,
  Collection,
  Product,
  ProductVariant,
  Inventory,
  StockAdjustment,
  CustomerCommerce,
  CommerceReceipt,
  CheckoutQuote,
  CommerceOrder,
  PaymentEvent,
]) {
  await Model.createIndexes();
}
await mongoose.connection.db
  .collection(catalogueControlCollection)
  .updateOne({ _id: 'catalogue' }, { $setOnInsert: { revision: 0 } }, { upsert: true });

const roots = {};
for (const [slug, name] of [
  ['rings', 'Rings'],
  ['earrings', 'Earrings'],
  ['necklaces', 'Necklaces'],
  ['bracelets', 'Bracelets'],
]) {
  roots[slug] = await upsertCategory(slug, name);
}
const subs = {
  rings: await upsertCategory('solitaire', 'Solitaire Rings', roots.rings),
  earrings: await upsertCategory('stud', 'Stud Earrings', roots.earrings),
  necklaces: await upsertCategory('pendant', 'Pendant Necklaces', roots.necklaces),
  bracelets: await upsertCategory('chain', 'Chain Bracelets', roots.bracelets),
};

for (const spec of catalogue) {
  await replaceLabProduct(spec, roots[spec.category], subs[spec.category]);
}

const password = randomBytes(18).toString('base64url');
const adminPassword = randomBytes(18).toString('base64url');
const customerHash = await hashPassword(password);
const adminHash = await hashPassword(adminPassword);

await User.findOneAndUpdate(
  { email: 'lab-buyer@example.test' },
  {
    email: 'lab-buyer@example.test',
    fullName: 'Lab Buyer',
    role: 'customer',
    status: 'active',
    passwordHash: customerHash,
    emailVerifiedAt: new Date(),
  },
  { upsert: true, setDefaultsOnInsert: true },
);
await User.findOneAndUpdate(
  { email: adminAccountKey('labadmin') },
  {
    email: adminAccountKey('labadmin'),
    fullName: 'Lab Administrator',
    role: 'admin',
    status: 'active',
    passwordHash: adminHash,
    emailVerifiedAt: new Date(),
    adminDevelopmentOnly: false,
    adminAllowsShortPassphrase: false,
  },
  { upsert: true, setDefaultsOnInsert: true },
);

writeFileSync(
  CREDENTIALS_PATH,
  JSON.stringify({
    database: config.database.dbName,
    customer: { email: 'lab-buyer@example.test', password },
    admin: { username: 'labadmin', password: adminPassword },
  }),
);
chmodSync(CREDENTIALS_PATH, 0o600);

const counts = {
  dbName: config.database.dbName,
  replicaSet: Boolean(hello.setName) || hello.msg === 'isdbgrid',
  products: await Product.countDocuments({ publicId: /^lab-/ }),
  variants: await ProductVariant.countDocuments({ publicId: /^lab-/ }),
  inventory: await Inventory.countDocuments(),
};
console.log(JSON.stringify(counts));
await database.disconnect();
