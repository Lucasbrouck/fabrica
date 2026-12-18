import prisma from '@/lib/prisma';
import { OrderStatus, Prisma } from '@prisma/client';
import { NextRequest, NextResponse } from 'next/server';
import { jwtVerify } from "jose";

export const dynamic = 'force-dynamic';

const JWT_SECRET = new TextEncoder().encode(
  process.env.JWT_SECRET || "pdv-fabrica-premium-secret-key-2026"
);

export async function GET(request: NextRequest) {
  try {
    const token = request.cookies.get("auth_token")?.value;

    if (!token) {
      return NextResponse.json({ error: 'Não autenticado' }, { status: 401 });
    }

    const { payload } = await jwtVerify(token, JWT_SECRET);
    const userId = payload.id as string;
    const role = payload.role as string;

    const { searchParams } = request.nextUrl;
    const limitParam = searchParams.get('limit');
    const offsetParam = searchParams.get('offset');
    const statusParam = searchParams.get('status');
    const paymentStatusParam = searchParams.get('paymentStatus');
    const lite = searchParams.get('lite') === 'true';

    let limit: number | undefined;
    if (limitParam !== null) {
      const parsedLimit = parseInt(limitParam, 10);
      if (Number.isFinite(parsedLimit) && parsedLimit > 0) {
        limit = Math.min(200, Math.max(1, parsedLimit));
      }
    }

    let offset = 0;
    if (offsetParam !== null) {
      const parsedOffset = parseInt(offsetParam, 10);
      if (Number.isFinite(parsedOffset) && parsedOffset >= 0) {
        offset = parsedOffset;
      }
    }

    const where: Prisma.OrderWhereInput = {};

    // Filter by userId if the user is a CUSTOMER (not ADMIN, GESTOR, or SEPARADOR)
    if (role === 'CUSTOMER') {
      where.userId = userId;
    }

    if (statusParam) {
      const allowedStatuses = new Set<string>(Object.values(OrderStatus));
      const validStatuses = statusParam
        .split(',')
        .map((s) => s.trim())
        .filter((s) => allowedStatuses.has(s)) as OrderStatus[];
      if (validStatuses.length > 0) {
        where.status = { in: validStatuses };
      }
    }

    if (paymentStatusParam) {
      const validPaymentStatuses = paymentStatusParam
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (validPaymentStatuses.length > 0) {
        where.asaasPaymentStatus = { in: validPaymentStatuses };
      }
    }

    const orders = await prisma.order.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: limit,
      skip: offset,
      select: {
        id: true,
        displayId: true,
        userId: true,
        status: true,
        totalPrice: true,
        discount: true,
        shipping: true,
        tax: true,
        receiverName: true,
        notes: true,
        deliveredAt: true,
        asaasPaymentId: true,
        asaasPaymentStatus: true,
        asaasPaymentUrl: true,
        asaasPaymentDueDate: true,
        createdAt: true,
        updatedAt: true,
        user: {
          select: { name: true, email: true },
        },
        ...(lite
          ? {}
          : {
              items: {
                include: { product: true },
              },
            }),
      },
    });

    return NextResponse.json(orders);
  } catch (error: any) {
    console.error("GET Orders Error:", error);
    if (error.code === 'ERR_JWT_CLAIM_VALIDATION_FAILED' || error.name === 'JWTClaimValidationFailed') {
        return NextResponse.json({ error: 'Sessão inválida' }, { status: 401 });
    }
    return NextResponse.json({ error: 'Erro ao buscar pedidos', details: error.message }, { status: 500 });
  }
}


export async function POST(request: Request) {
  try {
    const body = await request.json();
    const { userId, items, totalPrice, discount, shipping, tax } = body;

    if (!userId || !items || !Array.isArray(items) || items.length === 0) {
      return NextResponse.json(
        { error: 'Dados do pedido inválidos (userId ou items ausentes)' },
        { status: 400 }
      );
    }

    // Check if user exists
    const userExists = await prisma.user.findUnique({
      where: { id: userId },
    });

    if (!userExists) {
      return NextResponse.json(
        { error: `Usuário com ID ${userId} não encontrado no banco de dados.` },
        { status: 400 }
      );
    }

    // Constants for Day Check
    const daysPt = ["Domingo", "Segunda", "Terça", "Quarta", "Quinta", "Sexta", "Sábado"];
    const today = new Date();
    const todaySaoPaulo = new Date(today.toLocaleString("en-US", { timeZone: "America/Sao_Paulo" }));
    const todayStr = daysPt[todaySaoPaulo.getDay()];

    const isOrderDay = userExists.orderDays?.includes(todayStr);

    const finalShipping = isOrderDay ? 0 : (userExists.shippingCost || 0);
    const finalTax = isOrderDay ? 0 : (userExists.taxCost || 0);

    // Recalculate total price to include shipping and tax correctly
    const itemsTotal = items.reduce((sum: number, item: any) => sum + (item.price * item.quantity), 0);
    const finalTotalPrice = itemsTotal + finalShipping + finalTax - (discount || 0);

    const order = await prisma.order.create({
      data: {
        userId,
        totalPrice: finalTotalPrice,
        discount: discount || 0,
        shipping: finalShipping,
        tax: finalTax,
        status: OrderStatus.PLACED,
        items: {
          create: items.map((item: any) => ({
            productId: item.productId,
            quantity: item.quantity,
            price: item.price,
          })),
        },
      },
      include: { items: true },
    });
    
    return NextResponse.json(order);
  } catch (error: any) {
    console.error("Create Order Error:", error);
    return NextResponse.json(
      { error: 'Erro interno ao criar pedido', details: error.message },
      { status: 500 }
    );
  }
}
