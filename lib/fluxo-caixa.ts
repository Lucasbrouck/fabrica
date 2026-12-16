export interface SyncFactoryChargeParams {
  asaasPaymentId: string;
  orderNumber: string | number;
  customerName: string;
  totalPrice: number;
  dueDate: string;
  issueDate?: Date | string;
  paymentUrl?: string;
  obs?: string;
  originEvent?: 'created' | 'updated';
}

const DEFAULT_FINANCEIRO_API_URL = 'https://financeiro.jalapeno.app.br';
const DEFAULT_FINANCEIRO_FLUXO_ENDPOINT = '/api/integrations/fluxo-caixa';

function getFinanceiroApiUrl(): string {
  const rawUrl = process.env.FINANCEIRO_API_URL || DEFAULT_FINANCEIRO_API_URL;
  return rawUrl.replace(/\/+$/, '');
}

function getFluxoEndpointPath(): string {
  const rawPath = process.env.FINANCEIRO_FLUXO_ENDPOINT || DEFAULT_FINANCEIRO_FLUXO_ENDPOINT;
  const normalized = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  return normalized.replace(/\/+$/, '');
}

function getAuthHeaders(): Record<string, string> | null {
  const apiKey = process.env.FLUXO_INTEGRATION_API_KEY?.trim();
  if (apiKey) {
    return {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
    };
  }

  console.error('[Fluxo de Caixa] FLUXO_INTEGRATION_API_KEY não configurada.');
  return null;
}

export function buildAsaasExternalId(asaasPaymentId: string): string {
  return `ASAAS_FAB:${asaasPaymentId}`;
}

/**
 * Converte Date ou string ISO para YYYY-MM-DD (usado em issueDate e dueDate).
 */
export function formatDateYYYYMMDD(value?: Date | string | null): string {
  if (!value) {
    return new Date().toISOString().split('T')[0];
  }
  if (value instanceof Date) {
    return value.toISOString().split('T')[0];
  }
  const str = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    return str;
  }
  const parsed = new Date(str);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString().split('T')[0];
  }
  return str;
}

/**
 * Padroniza o nome da loja cliente conforme especificação do Dashboard Financeiro:
 * "Loja Taquara", "Loja Recreio" ou "Loja Tijuca".
 */
export function normalizeStoreName(rawName: string): string {
  const trimmed = (rawName || '').trim();
  const lower = trimmed.toLowerCase();

  if (lower.includes('taquara')) return 'Loja Taquara';
  if (lower.includes('recreio')) return 'Loja Recreio';
  if (lower.includes('tijuca')) return 'Loja Tijuca';

  return trimmed;
}

/**
 * Envia (cria ou atualiza por externalId) uma cobrança da Fábrica (Asaas)
 * para o Fluxo de Caixa / Fila de Aprovação do Dashboard Financeiro.
 * Não lança erro para não travar o fluxo principal de pedido/cobrança.
 */
export async function syncFactoryChargeToCashFlow(data: SyncFactoryChargeParams) {
  const headers = getAuthHeaders();
  if (!headers) return null;

  const baseUrl = getFinanceiroApiUrl();
  const endpointPath = getFluxoEndpointPath();
  const externalId = buildAsaasExternalId(data.asaasPaymentId);
  const dueDate = formatDateYYYYMMDD(data.dueDate);
  const issueDate = formatDateYYYYMMDD(data.issueDate);

  const defaultObs =
    data.originEvent === 'updated'
      ? `Pedido Fábrica #${data.orderNumber} — valor/dados atualizados`
      : `Pedido Fábrica #${data.orderNumber}`;

  const payload = {
    externalId,
    sourceSystem: 'pdv-fabrica',
    requiresApproval: true,
    originEvent: data.originEvent || 'created',
    businessUnit: 'conta-fabrica',
    centroDeCusto: 'FABRICA',
    pagRec: 'Recebimento',
    issueDate,
    dueDate,
    paymentDate: dueDate,
    nf: String(data.orderNumber),
    clienteFornecedor: normalizeStoreName(data.customerName),
    conta: 'Clara',
    valor: Math.abs(Number(data.totalPrice)),
    obs: data.obs || defaultObs,
    paymentUrl: data.paymentUrl || '',
    attachmentUrl: data.paymentUrl || '',
    mesCompetencia: '',
    categoria: '',
    isEstimated: false,
    isPaid: false,
  };

  try {
    const response = await fetch(`${baseUrl}${endpointPath}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const err = await response.json().catch(() => ({}));
      console.error(
        `[Fluxo de Caixa] Erro ao integrar cobrança ${externalId} (${response.status}):`,
        err.error || response.statusText
      );
      return null;
    }

    const result = await response.json().catch(() => ({}));
    const statusInfo = result?.approvalStatus ? `, status: ${result.approvalStatus}` : '';
    console.log(
      `[Fluxo de Caixa] Cobrança ${externalId} sincronizada com sucesso (pedido #${data.orderNumber}, action: ${result?.action || 'ok'}${statusInfo})`
    );
    return result;
  } catch (error) {
    console.error(`[Fluxo de Caixa] Falha de rede ao integrar cobrança ${externalId}:`, error);
    return null;
  }
}

/**
 * Remove/cancela um lançamento (na fila de aprovação ou no Fluxo de Caixa)
 * quando a cobrança é cancelada/excluída no Asaas.
 * Não lança erro para não travar o webhook.
 */
export async function deleteFactoryChargeFromCashFlow(asaasPaymentId: string) {
  const headers = getAuthHeaders();
  if (!headers) return null;

  const baseUrl = getFinanceiroApiUrl();
  const endpointPath = getFluxoEndpointPath();
  const externalId = buildAsaasExternalId(asaasPaymentId);

  try {
    const response = await fetch(
      `${baseUrl}${endpointPath}/${encodeURIComponent(externalId)}`,
      {
        method: 'DELETE',
        headers,
      }
    );

    if (!response.ok) {
      if (response.status === 404) {
        console.log(`[Fluxo de Caixa] Lançamento ${externalId} não encontrado para exclusão (404).`);
        return null;
      }
      const err = await response.json().catch(() => ({}));
      if (response.status === 409) {
        console.warn(
          `[Fluxo de Caixa] Conflito (409) ao cancelar ${externalId}: lançamento já confirmado/baixado no banco. Necessário estorno manual no Financeiro.`,
          err.error || ''
        );
        return { conflict: true, ...err };
      }
      console.error(
        `[Fluxo de Caixa] Erro ao remover cobrança ${externalId} (${response.status}):`,
        err.error || response.statusText
      );
      return null;
    }

    const result = await response.json().catch(() => ({}));
    console.log(`[Fluxo de Caixa] Lançamento ${externalId} removido/cancelado com sucesso.`);
    return result;
  } catch (error) {
    console.error(`[Fluxo de Caixa] Falha de rede ao remover cobrança ${externalId}:`, error);
    return null;
  }
}

/**
 * Envia notificação via ntfy.sh ao gerar uma nova cobrança.
 */
export async function notifyChargeGenerated(orderNumber: string | number) {
  try {
    await fetch('https://ntfy.sh/jalacobrancagerada_r4y7', {
      method: 'POST',
      body: 'uma cobrança foi gerada',
    });
    console.log(`[ntfy] Notificação enviada com sucesso para o pedido ${orderNumber}`);
  } catch (ntfyError) {
    console.error('[ntfy] Erro ao enviar notificação:', ntfyError);
  }
}
