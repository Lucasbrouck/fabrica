import { NextResponse } from 'next/server';
import prisma from '@/lib/prisma';
import { OrderStatus } from '@prisma/client';
import {
  syncFactoryChargeToCashFlow,
  deleteFactoryChargeFromCashFlow,
} from '@/lib/fluxo-caixa';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ orderId: string }> }
) {
  const { orderId } = await params;
  try {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        items: {
          include: {
            product: true
          }
        },
        user: {
          select: {
            name: true,
          }
        }
      }
    });

    if (!order) {
      return NextResponse.json({ error: 'Pedido não encontrado' }, { status: 404 });
    }

    // Hack para Windows: busca barcodes e pickedQuantity via SQL puro para evitar travas de tipo Prisma
    const [barcodes, pickedQuantities] = await Promise.all([
      prisma.$queryRawUnsafe<any[]>(`SELECT "id", "barcode" FROM "Product"`),
      prisma.$queryRaw<any[]>`SELECT "id", "pickedQuantity" FROM "OrderItem" WHERE "orderId" = ${orderId}`
    ]);

    const formattedItems = order.items.map((item: any) => {
      const b = barcodes.find((b: any) => b.id === item.productId);
      const pq = pickedQuantities.find((p: any) => p.id === item.id);
      
      return {
        ...item,
        pickedQuantity: pq ? (pq.pickedQuantity || 0) : 0,
        product: item.product ? {
          ...item.product,
          barcode: b ? b.barcode : null
        } : null
      };
    });

    const formattedOrder = {
      ...order,
      items: formattedItems
    };

    return NextResponse.json(formattedOrder);
  } catch (error: any) {
    console.error("Get Order Error:", error);
    return NextResponse.json({ error: 'Erro ao buscar pedido', details: error.message }, { status: 500 });
  }
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ orderId: string }> }
) {
  const { orderId } = await params;
  try {
    const body = await request.json();
    const { status, items, notes, discount, shipping, tax } = body;

    const existingOrder = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        items: true,
        user: { select: { name: true } },
      }
    });

    if (!existingOrder) {
      return NextResponse.json({ error: 'Pedido não encontrado' }, { status: 404 });
    }

    if (existingOrder.status === 'DELIVERED') {
      return NextResponse.json({ error: 'Não é possível editar pedidos já concluídos' }, { status: 400 });
    }

    if (existingOrder.status === 'CANCELLED') {
      return NextResponse.json({ error: 'Não é possível editar pedidos cancelados' }, { status: 400 });
    }

    if (existingOrder.status === 'DISPATCHED') {
      if (status !== undefined && status !== 'DELIVERED' && status !== 'CANCELLED') {
        return NextResponse.json({ error: 'Pedidos despachados só podem ser concluídos ou cancelados' }, { status: 400 });
      }
      if (
        items !== undefined ||
        notes !== undefined ||
        (discount !== undefined && Number(discount) !== existingOrder.discount) ||
        (shipping !== undefined && Number(shipping) !== existingOrder.shipping) ||
        (tax !== undefined && Number(tax) !== existingOrder.tax)
      ) {
        return NextResponse.json({ error: 'Não é possível editar itens de pedidos já despachados' }, { status: 400 });
      }
    }

    const parseNonNegativeNumber = (value: unknown, fallback: number, label: string) => {
      if (value === undefined) return { ok: true as const, value: fallback };
      const parsed = Number(value);
      if (!Number.isFinite(parsed) || parsed < 0) {
        return { ok: false as const, error: `${label} inválido` };
      }
      return { ok: true as const, value: parsed };
    };

    const discountRes = parseNonNegativeNumber(discount, existingOrder.discount || 0, 'Desconto');
    if (!discountRes.ok) {
      return NextResponse.json({ error: discountRes.error }, { status: 400 });
    }
    const shippingRes = parseNonNegativeNumber(shipping, existingOrder.shipping || 0, 'Frete');
    if (!shippingRes.ok) {
      return NextResponse.json({ error: shippingRes.error }, { status: 400 });
    }
    const taxRes = parseNonNegativeNumber(tax, existingOrder.tax || 0, 'Taxa');
    if (!taxRes.ok) {
      return NextResponse.json({ error: taxRes.error }, { status: 400 });
    }

    const finalDiscount = discountRes.value;
    const finalShipping = shippingRes.value;
    const finalTax = taxRes.value;

    let normalizedItems: Array<{ productId: string; quantity: number; price: number }> | undefined;
    if (items !== undefined) {
      if (!Array.isArray(items) || items.length === 0) {
        return NextResponse.json({ error: 'O pedido precisa ter pelo menos um item' }, { status: 400 });
      }

      normalizedItems = [];
      for (const item of items) {
        const productId = typeof item?.productId === 'string' ? item.productId.trim() : '';
        const quantity = Number(item?.quantity);
        const price = Number(item?.price);

        if (
          !productId ||
          !Number.isInteger(quantity) ||
          quantity < 0 ||
          !Number.isFinite(price) ||
          price < 0
        ) {
          return NextResponse.json({ error: 'Dados dos itens do pedido inválidos' }, { status: 400 });
        }

        normalizedItems.push({ productId, quantity, price });
      }
    }

    const existingPickedByProduct = new Map<string, number>();
    for (const existingItem of existingOrder.items) {
      const prevPicked = existingPickedByProduct.get(existingItem.productId) || 0;
      existingPickedByProduct.set(
        existingItem.productId,
        prevPicked + ((existingItem as any).pickedQuantity || 0)
      );
    }

    const orderItems = normalizedItems || existingOrder.items;
    const subtotal = orderItems.reduce(
      (acc: number, item: any) => acc + (Number(item.price) * Number(item.quantity)),
      0
    );
    const finalTotal = Math.max(0, subtotal + finalShipping + finalTax - finalDiscount);

    const order = await prisma.order.update({
      where: { id: orderId },
      data: {
        status: (status as OrderStatus) || undefined,
        notes: notes !== undefined ? notes : undefined,
        discount: finalDiscount,
        shipping: finalShipping,
        tax: finalTax,
        totalPrice: finalTotal,
        deliveredAt: status === 'DELIVERED' ? new Date() : undefined,
        items: normalizedItems ? {
          deleteMany: {},
          create: normalizedItems.map((item) => ({
            productId: item.productId,
            quantity: item.quantity,
            price: item.price,
            pickedQuantity: Math.min(item.quantity, existingPickedByProduct.get(item.productId) || 0),
          }))
        } : undefined
      } as any,
      include: {
        items: {
          include: {
            product: true
          }
        },
        user: {
          select: {
            name: true,
            email: true,
          }
        }
      }
    });
    
    // Sincroniza alterações ou cancelamento com o Fluxo de Caixa caso já exista cobrança emitida
    if (existingOrder.asaasPaymentId) {
      const orderNumber = existingOrder.displayId || orderId;

      if (status === 'CANCELLED') {
        await deleteFactoryChargeFromCashFlow(existingOrder.asaasPaymentId);
      } else if (
        status !== 'CANCELLED' &&
        (finalTotal !== existingOrder.totalPrice ||
          normalizedItems !== undefined ||
          discount !== undefined ||
          shipping !== undefined ||
          tax !== undefined)
      ) {
        const dueDate = existingOrder.asaasPaymentDueDate;
        if (dueDate) {
          await syncFactoryChargeToCashFlow({
            asaasPaymentId: existingOrder.asaasPaymentId,
            orderNumber,
            customerName: existingOrder.user?.name || '',
            totalPrice: finalTotal,
            dueDate,
            issueDate: existingOrder.createdAt,
            paymentUrl: existingOrder.asaasPaymentUrl || '',
            obs: `Pedido Fábrica #${orderNumber} — valor atualizado após ajuste no pedido`,
            originEvent: 'updated',
          });
        }
      }
    }
    
    return NextResponse.json(order);
  } catch (error: any) {
    console.error("Patch Order Error:", error);
    return NextResponse.json({ error: 'Erro interno ao atualizar pedido', details: error.message }, { status: 500 });
  }
}
