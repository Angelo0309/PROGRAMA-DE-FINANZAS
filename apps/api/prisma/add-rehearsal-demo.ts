import { randomUUID } from 'node:crypto';

import dotenv from 'dotenv';

import { PrismaService } from '../src/database/prisma.service.js';
import { CreditOperationsService } from '../src/modules/operations/credit-operations.service.js';
import { PrismaCreditOperationsRepository } from '../src/modules/operations/prisma-credit-operations.repository.js';

dotenv.config({ path: '.env' });

const databaseUrl = process.env.DATABASE_URL;
const expectedDatabase = process.env.DEMO_TARGET_DATABASE;
if (!databaseUrl || !expectedDatabase || decodeURIComponent(new URL(databaseUrl).pathname.slice(1)) !== expectedDatabase) {
  throw new Error('Indique DEMO_TARGET_DATABASE con el nombre exacto de la base seleccionada.');
}

const prisma = new PrismaService();
try {
  const store = await prisma.store.findUniqueOrThrow({ where: { taxId: '20123456789' } });
  const admin = await prisma.user.findUniqueOrThrow({ where: { email: 'negocio@credicuenta.test' } });
  const product = await prisma.productService.findUniqueOrThrow({
    where: { storeId_sku: { storeId: store.id, sku: 'PROD-001' } },
  });
  const templateAccount = await prisma.creditAccount.findUniqueOrThrow({
    where: { storeId_accountNumber: { storeId: store.id, accountNumber: 'CC-000001' } },
  });
  const template = await prisma.creditCondition.findUniqueOrThrow({
    where: { accountId_version: { accountId: templateAccount.id, version: 1 } },
  });
  if (!store.active || !admin.active || !product.active) {
    throw new Error('La tienda, el administrador y el producto de demostración deben estar activos.');
  }

  const customer = await prisma.customer.upsert({
    where: { storeId_documentType_documentNumber: { storeId: store.id, documentType: 'DNI', documentNumber: '70000005' } },
    update: {},
    create: {
      id: '30000000-0000-4000-8000-000000000006', storeId: store.id,
      documentType: 'DNI', documentNumber: '70000005', fullName: 'Elena Rojas Demo',
      phone: '+51 900 000 006', address: 'Pago vencido disponible para ensayo',
    },
  });
  if (customer.fullName !== 'Elena Rojas Demo' || !customer.active) {
    throw new Error('El documento de Elena ya pertenece a otro cliente o está inactivo.');
  }
  const account = await prisma.creditAccount.upsert({
    where: { storeId_accountNumber: { storeId: store.id, accountNumber: 'CC-DEMO-ENSAYO' } },
    update: {},
    create: {
      id: '40000000-0000-4000-8000-000000000006', storeId: store.id,
      customerId: customer.id, accountNumber: 'CC-DEMO-ENSAYO', currency: 'PEN',
      creditLimit: '1000.0000',
    },
  });
  if (account.customerId !== customer.id || !account.active) {
    throw new Error('La cuenta de ensayo ya pertenece a otro cliente o está inactiva.');
  }
  await prisma.creditCondition.upsert({
    where: { accountId_version: { accountId: account.id, version: 1 } },
    update: {},
    create: {
      id: '50000000-0000-4000-8000-000000000006', storeId: store.id, accountId: account.id, version: 1,
      compensatoryRateKind: template.compensatoryRateKind,
      compensatoryRate: template.compensatoryRate,
      lateRateKind: template.lateRateKind,
      lateRate: template.lateRate,
      billingDay: template.billingDay, dueDay: template.dueDay,
      maxInstallments: template.maxInstallments, graceMonths: template.graceMonths,
      validFrom: template.validFrom,
    },
  });
  const operations = new CreditOperationsService(new PrismaCreditOperationsRepository(prisma), randomUUID);
  const purchase = await operations.createPurchase({
    storeId: store.id, accountId: account.id, operatorUserId: admin.id,
    idempotencyKey: 'demo-rehearsal-payable-purchase-v1',
    purchasedAt: '2026-09-20T10:00:00-05:00', currency: 'PEN', mode: 'END_OF_MONTH',
    items: [{ productId: product.id, quantity: '1' }],
  });
  await operations.createCut({
    storeId: store.id, accountId: account.id,
    idempotencyKey: 'demo-rehearsal-payable-cut-v1', cutAt: purchase.assignedCutAt,
  });
  const saved = await prisma.creditAccount.findUniqueOrThrow({
    where: { storeId_accountNumber: { storeId: store.id, accountNumber: 'CC-DEMO-ENSAYO' } },
    include: { purchases: true, cuts: true, payments: true },
  });
  console.log(JSON.stringify({
    account: saved.accountNumber,
    demoPurchases: saved.purchases.filter((item) => item.idempotencyKey === 'demo-rehearsal-payable-purchase-v1').length,
    otherPurchases: saved.purchases.filter((item) => item.idempotencyKey !== 'demo-rehearsal-payable-purchase-v1').length,
    cuts: saved.cuts.length, payments: saved.payments.length,
  }));
} finally {
  await prisma.$disconnect();
}
