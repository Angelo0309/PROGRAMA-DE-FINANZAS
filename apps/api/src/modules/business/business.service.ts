import { createHash, randomBytes } from 'node:crypto';

import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { Decimal } from 'decimal.js';
import { DateTime } from 'luxon';

import { PrismaService } from '../../database/prisma.service.js';
import {
  calculateAmountDue,
  summarizeInitialCapitalization,
} from '../finance/domain/financial-engine.js';
import { effectiveObligationStatus } from '../finance/domain/obligation-status.js';

@Injectable()
export class BusinessService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async listClients(storeId: string) {
    const clients = await this.prisma.customer.findMany({
      where: { storeId, active: true },
      orderBy: { fullName: 'asc' },
      select: {
        id: true,
        documentType: true,
        documentNumber: true,
        fullName: true,
        phone: true,
        address: true,
        userId: true,
        invitations: {
          where: { status: 'PENDING', expiresAt: { gt: new Date() } },
          select: { id: true },
          take: 1,
        },
      },
    });
    return clients.map(({ userId, invitations, ...client }) => ({
      ...client,
      hasPortalAccess: userId !== null,
      hasPendingInvitation: invitations.length > 0,
    }));
  }

  async createClient(
    storeId: string,
    input: {
      documentType: string;
      documentNumber: string;
      fullName: string;
      phone?: string;
      address?: string;
      userId?: string;
    },
    actorId: string,
  ) {
    return this.prisma.$transaction(async (transaction) => {
      const client = await transaction.customer.create({
        data: { storeId, ...input },
        select: {
          id: true,
          documentType: true,
          documentNumber: true,
          fullName: true,
          phone: true,
          address: true,
          userId: true,
        },
      });
      await transaction.auditEvent.create({
        data: {
          storeId,
          userId: actorId,
          event: 'CLIENT_CREATED',
          entity: 'CLIENTE',
          entityId: client.id,
        },
      });
      const { userId, ...view } = client;
      return {
        ...view,
        hasPortalAccess: userId !== null,
        hasPendingInvitation: false,
      };
    });
  }

  async createClientInvitation(
    storeId: string,
    clientId: string,
    input: { email: string; expiresAt: string },
    actorId: string,
    now = new Date(),
  ) {
    const expiresAt = new Date(input.expiresAt);
    if (Number.isNaN(expiresAt.getTime()) || expiresAt <= now) {
      throw new BadRequestException('El vencimiento de la invitación debe ser futuro.');
    }
    const email = input.email.trim().toLowerCase();
    const token = randomBytes(32).toString('base64url');
    const tokenHash = createHash('sha256').update(token).digest('hex');

    const invitation = await this.prisma.$transaction(async (transaction) => {
      const client = await transaction.customer.findFirst({
        where: { id: clientId, storeId, active: true },
        select: { id: true, userId: true },
      });
      if (!client) throw new NotFoundException('Cliente no encontrado.');
      if (client.userId) {
        throw new BadRequestException('El cliente ya tiene acceso al portal.');
      }
      const existingUser = await transaction.user.findUnique({
        where: { email },
        select: { id: true },
      });
      if (existingUser) {
        throw new BadRequestException('El correo ya pertenece a un usuario registrado.');
      }
      const pending = await transaction.userInvitation.findFirst({
        where: {
          customerId: clientId,
          storeId,
          status: 'PENDING',
          expiresAt: { gt: now },
        },
        select: { id: true },
      });
      if (pending) {
        throw new BadRequestException('El cliente ya tiene una invitación vigente.');
      }
      const created = await transaction.userInvitation.create({
        data: {
          customerId: clientId,
          storeId,
          email,
          platformRole: 'USER',
          storeRole: 'CLIENT',
          expiresAt,
          tokenHash,
          issuedById: actorId,
        },
      });
      await transaction.auditEvent.create({
        data: {
          userId: actorId,
          storeId,
          event: 'CLIENT_INVITATION_CREATED',
          entity: 'INVITACION_USUARIO',
          entityId: created.id,
          details: { customerId: clientId, email },
        },
      });
      return created;
    });

    return {
      id: invitation.id,
      email: invitation.email,
      token,
      expiresAt: invitation.expiresAt.toISOString(),
    };
  }

  deactivateClient(storeId: string, clientId: string, actorId: string) {
    return this.prisma.$transaction(async (transaction) => {
      const result = await transaction.customer.updateMany({
        where: { id: clientId, storeId, active: true },
        data: { active: false },
      });
      if (result.count === 0) throw new NotFoundException('Cliente no encontrado.');
      await transaction.creditAccount.updateMany({
        where: { customerId: clientId, storeId, active: true },
        data: { active: false },
      });
      await transaction.auditEvent.create({
        data: {
          storeId,
          userId: actorId,
          event: 'CLIENT_DEACTIVATED',
          entity: 'CLIENTE',
          entityId: clientId,
        },
      });
      return { id: clientId, active: false };
    });
  }

  async listProducts(storeId: string) {
    const products = await this.prisma.productService.findMany({
      where: { storeId },
      orderBy: { name: 'asc' },
    });
    return products.map((product) => ({
      id: product.id,
      sku: product.sku,
      name: product.name,
      description: product.description,
      unitPrice: product.unitPrice.toFixed(4),
      currency: product.currency,
      imageUrl: product.imageUrl,
      active: product.active,
    }));
  }

  async createProduct(
    storeId: string,
    input: {
      sku: string;
      name: string;
      description?: string;
      unitPrice: string;
      currency: string;
      imageUrl?: string;
    },
    actorId: string,
  ) {
    return this.prisma.$transaction(async (transaction) => {
      const product = await transaction.productService.create({
        data: { storeId, ...input },
      });
      await transaction.auditEvent.create({
        data: {
          storeId,
          userId: actorId,
          event: 'PRODUCT_CREATED',
          entity: 'PRODUCTO_SERVICIO',
          entityId: product.id,
        },
      });
      return {
        id: product.id,
        sku: product.sku,
        name: product.name,
        description: product.description,
        unitPrice: product.unitPrice.toFixed(4),
        currency: product.currency,
        imageUrl: product.imageUrl,
        active: product.active,
      };
    });
  }

  deactivateProduct(storeId: string, productId: string, actorId: string) {
    return this.prisma.$transaction(async (transaction) => {
      const result = await transaction.productService.updateMany({
        where: { id: productId, storeId, active: true },
        data: { active: false },
      });
      if (result.count === 0) throw new NotFoundException('Producto o servicio no encontrado.');
      await transaction.auditEvent.create({
        data: {
          storeId,
          userId: actorId,
          event: 'PRODUCT_DEACTIVATED',
          entity: 'PRODUCTO_SERVICIO',
          entityId: productId,
        },
      });
      return { id: productId, active: false };
    });
  }

  reactivateProduct(storeId: string, productId: string, actorId: string) {
    return this.prisma.$transaction(async (transaction) => {
      const result = await transaction.productService.updateMany({
        where: { id: productId, storeId, active: false },
        data: { active: true },
      });
      if (result.count === 0) throw new NotFoundException('Producto o servicio inactivo no encontrado.');
      await transaction.auditEvent.create({ data: {
        storeId, userId: actorId, event: 'PRODUCT_REACTIVATED',
        entity: 'PRODUCTO_SERVICIO', entityId: productId,
      } });
      return { id: productId, active: true };
    });
  }

  async listAccounts(storeId: string) {
    const accounts = await this.prisma.creditAccount.findMany({
      where: { storeId, active: true },
      include: {
        customer: { select: { fullName: true } },
        conditions: { orderBy: { version: 'desc' }, take: 1 },
      },
      orderBy: { accountNumber: 'asc' },
    });
    return accounts.map((account) => {
      const currentCondition = account.conditions[0];
      return {
        id: account.id,
        accountNumber: account.accountNumber,
        customerId: account.customerId,
        customerName: account.customer.fullName,
        currency: account.currency,
        creditLimit: account.creditLimit.toFixed(2),
        originalOutstanding: account.originalOutstanding.toFixed(2),
        ...(currentCondition ? {
          currentCondition: {
            id: currentCondition.id,
            version: currentCondition.version,
            compensatoryRateKind: currentCondition.compensatoryRateKind,
            compensatoryRate: currentCondition.compensatoryRate.toFixed(12),
            lateRateKind: currentCondition.lateRateKind,
            lateRate: currentCondition.lateRate.toFixed(12),
            billingDay: currentCondition.billingDay,
            dueDay: currentCondition.dueDay,
            maxInstallments: currentCondition.maxInstallments,
            graceMonths: currentCondition.graceMonths,
            validFrom: currentCondition.validFrom.toISOString(),
            validUntil: currentCondition.validUntil?.toISOString() ?? null,
          },
        } : {}),
      };
    });
  }

  async createAccount(
    storeId: string,
    input: {
      customerId: string;
      accountNumber: string;
      currency: string;
      creditLimit: string;
      initialCondition?: {
        compensatoryRateKind: 'EFFECTIVE_ANNUAL' | 'NOMINAL_ANNUAL';
        compensatoryRate: string;
        lateRateKind: 'EFFECTIVE_ANNUAL' | 'NOMINAL_ANNUAL';
        lateRate: string;
        billingDay: number;
        dueDay: number;
        maxInstallments: number;
        graceMonths: number;
        validFrom: string;
      };
    },
    actorId: string,
  ) {
    return this.prisma.$transaction(async (transaction) => {
      const customer = await transaction.customer.findUnique({
        where: { id_storeId: { id: input.customerId, storeId } },
      });
      if (!customer?.active) throw new NotFoundException('Cliente no encontrado.');
      const { initialCondition, ...accountInput } = input;
      const account = await transaction.creditAccount.create({
        data: { storeId, ...accountInput },
      });
      const condition = initialCondition
        ? await transaction.creditCondition.create({
          data: {
            storeId,
            accountId: account.id,
            ...initialCondition,
            validFrom: new Date(initialCondition.validFrom),
            version: 1,
          },
        })
        : null;
      await transaction.auditEvent.create({
        data: {
          storeId,
          userId: actorId,
          event: 'CREDIT_ACCOUNT_CREATED',
          entity: 'CUENTA_CREDITO',
          entityId: account.id,
        },
      });
      if (condition) {
        await transaction.auditEvent.create({
          data: {
            storeId,
            userId: actorId,
            event: 'CREDIT_CONDITION_VERSIONED',
            entity: 'CONDICION_CREDITICIA',
            entityId: condition.id,
          },
        });
      }
      return {
        id: account.id,
        accountNumber: account.accountNumber,
        customerId: account.customerId,
        currency: account.currency,
        creditLimit: account.creditLimit.toFixed(2),
        originalOutstanding: account.originalOutstanding.toFixed(2),
        ...(condition ? {
          currentCondition: {
            ...condition,
            compensatoryRate: condition.compensatoryRate.toFixed(12),
            lateRate: condition.lateRate.toFixed(12),
            validFrom: condition.validFrom.toISOString(),
            validUntil: condition.validUntil?.toISOString() ?? null,
          },
        } : {}),
      };
    });
  }

  deactivateAccount(storeId: string, accountId: string, actorId: string) {
    return this.prisma.$transaction(async (transaction) => {
      const result = await transaction.creditAccount.updateMany({
        where: { id: accountId, storeId, active: true },
        data: { active: false },
      });
      if (result.count === 0) throw new NotFoundException('Cuenta no encontrada.');
      await transaction.auditEvent.create({
        data: {
          storeId,
          userId: actorId,
          event: 'CREDIT_ACCOUNT_DEACTIVATED',
          entity: 'CUENTA_CREDITO',
          entityId: accountId,
        },
      });
      return { id: accountId, active: false };
    });
  }

  async addCreditCondition(
    storeId: string,
    accountId: string,
    input: {
      compensatoryRateKind: 'EFFECTIVE_ANNUAL' | 'NOMINAL_ANNUAL';
      compensatoryRate: string;
      lateRateKind: 'EFFECTIVE_ANNUAL' | 'NOMINAL_ANNUAL';
      lateRate: string;
      billingDay: number;
      dueDay: number;
      maxInstallments: number;
      graceMonths: number;
      validFrom: string;
    },
    actorId: string,
  ) {
    return this.prisma.$transaction(
      async (transaction) => {
        const account = await transaction.creditAccount.findUnique({
          where: { id_storeId: { id: accountId, storeId } },
        });
        if (!account?.active) throw new NotFoundException('Cuenta no encontrada.');
        const previous = await transaction.creditCondition.findFirst({
          where: { accountId },
          orderBy: { version: 'desc' },
        });
        const validFrom = new Date(input.validFrom);
        if (previous && previous.validUntil === null) {
          await transaction.creditCondition.update({
            where: { id: previous.id },
            data: { validUntil: validFrom },
          });
        }
        const condition = await transaction.creditCondition.create({
          data: {
            storeId,
            accountId,
            ...input,
            validFrom,
            version: (previous?.version ?? 0) + 1,
          },
        });
        await transaction.auditEvent.create({
          data: {
            storeId,
            userId: actorId,
            event: 'CREDIT_CONDITION_VERSIONED',
            entity: 'CONDICION_CREDITICIA',
            entityId: condition.id,
          },
        });
        return {
          ...condition,
          compensatoryRate: condition.compensatoryRate.toFixed(12),
          lateRate: condition.lateRate.toFixed(12),
          validFrom: condition.validFrom.toISOString(),
          validUntil: condition.validUntil?.toISOString() ?? null,
        };
      },
      { isolationLevel: 'Serializable' },
    );
  }

  async getSchedule(storeId: string, accountId: string, now = new Date()) {
    const obligations = await this.prisma.obligation.findMany({
      where: { credit: { storeId, accountId } },
      include: {
        credit: {
          select: {
            purchaseId: true,
            principal: true,
            currency: true,
            purchase: {
              select: {
                mode: true,
                purchasedAt: true,
                condition: { select: { dueDay: true } },
              },
            },
          },
        },
      },
      orderBy: [{ dueDate: 'asc' }, { installmentNumber: 'asc' }],
    });
    const firstByPurchase = new Map<string, (typeof obligations)[number]>();
    for (const obligation of obligations) {
      const current = firstByPurchase.get(obligation.credit.purchaseId);
      if (!current || obligation.installmentNumber < current.installmentNumber) {
        firstByPurchase.set(obligation.credit.purchaseId, obligation);
      }
    }
    return obligations.map((item) => ({
      id: item.id,
      purchaseId: item.credit.purchaseId,
      purchasedAt: item.credit.purchase.purchasedAt.toISOString(),
      installmentNumber: item.installmentNumber,
      dueDate: item.dueDate.toISOString().slice(0, 10),
      openingBalance: item.openingBalance.toFixed(2),
      principalDue: item.principalDue.toFixed(2),
      compensatoryInterest: item.compensatoryInterest.toFixed(2),
      lateInterest: item.lateInterest.toFixed(2),
      amountDue: item.amountDue.toFixed(2),
      paidAmount: item.paidAmount.toFixed(2),
      currency: item.credit.currency,
      status: effectiveObligationStatus(item.status, item.dueDate, now),
      capitalization: item.credit.purchase.mode === 'INSTALLMENTS'
        ? summarizeInitialCapitalization({
            purchaseDate: DateTime.fromJSDate(item.credit.purchase.purchasedAt, { zone: 'utc' })
              .setZone('America/Lima')
              .toISODate()!,
            firstDueDate: firstByPurchase.get(item.credit.purchaseId)!.dueDate
              .toISOString()
              .slice(0, 10),
            paymentDay: item.credit.purchase.condition.dueDay,
            originalPrincipal: item.credit.principal.toString(),
            capitalizedPrincipal: firstByPurchase
              .get(item.credit.purchaseId)!
              .openingBalance.toString(),
          })
        : null,
    }));
  }

  async getPaymentQuote(storeId: string, accountId: string, paidAt: string) {
    const account = await this.prisma.creditAccount.findFirst({
      where: { id: accountId, storeId, active: true },
      select: { id: true, currency: true },
    });
    if (!account) throw new NotFoundException('Cuenta de crédito no encontrada.');
    const paymentInstant = DateTime.fromISO(paidAt, { setZone: true }).setZone('America/Lima');
    if (!paymentInstant.isValid) throw new BadRequestException('Fecha de pago inválida.');
    const paidOn = paymentInstant.toISODate()!;
    const obligations = await this.prisma.obligation.findMany({
      where: {
        credit: { storeId, accountId },
        dueDate: { lte: new Date(`${paidOn}T00:00:00.000Z`) },
        status: { in: ['PENDING', 'OVERDUE'] },
      },
      include: { credit: { select: { lateDailyRate: true } } },
      orderBy: [{ dueDate: 'asc' }, { id: 'asc' }],
    });
    const due = calculateAmountDue({
      paidAt: paidOn,
      obligations: obligations.map((obligation) => ({
        id: obligation.id,
        dueDate: obligation.dueDate.toISOString().slice(0, 10),
        baseAmount: obligation.amountDue.toString(),
        compensatoryInterest: obligation.compensatoryInterest.toString(),
        originalPrincipal: obligation.principalDue.toString(),
        lateDailyRate: new Decimal(obligation.credit.lateDailyRate.toString()),
      })),
    });
    return {
      accountId,
      paidOn,
      currency: account.currency,
      amount: due.moneyTotal,
      obligations: due.lines.map((line) => ({
        id: line.id,
        dueDate: line.dueDate,
        lateDays: line.lateDays,
        lateInterest: line.lateInterest.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
        compensatoryInterest: line.compensatoryInterest.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
        principal: line.originalPrincipal.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
      })),
    };
  }

  async getStatements(storeId: string, accountId: string) {
    const cuts = await this.prisma.cut.findMany({
      where: { storeId, accountId },
      orderBy: { cutAt: 'desc' },
      include: { details: { include: { obligation: { select: { status: true } } } } },
    });
    return cuts.map((cut) => ({
      id: cut.id,
      cutAt: cut.cutAt.toISOString(),
      periodStart: cut.periodStart.toISOString().slice(0, 10),
      periodEnd: cut.periodEnd.toISOString().slice(0, 10),
      dueDate: cut.dueDate.toISOString().slice(0, 10),
      currency: cut.currency,
      totalDue: cut.totalDue.toFixed(2),
      paymentStatus: cut.details.length === 0 ? 'NO_CHARGE'
        : cut.details.every((detail) => detail.obligation.status === 'PAID')
          ? 'PAID' : cut.details.some((detail) => detail.obligation.status === 'PAID') ? 'PARTIAL' : 'PENDING',
    }));
  }

  async getReceipt(storeId: string, paymentId: string) {
    const payment = await this.prisma.payment.findFirst({
      where: { id: paymentId, storeId },
      include: { details: true },
    });
    if (!payment) throw new NotFoundException('Pago no encontrado.');
    return {
      id: payment.id,
      receiptNumber: payment.receiptNumber,
      paidAt: payment.paidAt.toISOString(),
      currency: payment.currency,
      amount: payment.amount.toFixed(2),
      allocations: payment.details.map((detail) => ({
        obligationId: detail.obligationId,
        lateInterestPaid: detail.lateInterestPaid.toFixed(2),
        compensatoryPaid: detail.compensatoryPaid.toFixed(2),
        principalPaid: detail.principalPaid.toFixed(2),
      })),
    };
  }
}
