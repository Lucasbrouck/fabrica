# Especificação — Fluxo de Aprovação de Entradas Integradas (Dashboard Financeiro)

Este documento orienta a implementação da **Fila e Tela de Aprovação** no **Dashboard Financeiro Jalapeño** para lançamentos recebidos via integração externa (**PDV Fábrica / Asaas** e **Contas a Pagar**).

> **Objetivo**: Nenhum lançamento vindo de integração entra diretamente em `cash_flow_entries` (nem altera o saldo projetado). Primeiro ele entra como **Pendente de Aprovação**, onde o ADM do Financeiro pode revisar, **editar valor, data de emissão e data de vencimento/pagamento**, e então **Aprovar** (efetivando no Fluxo de Caixa) ou **Rejeitar**.

---

## 1. Visão Geral do Fluxo

```mermaid
flowchart LR
    A["PDV Fábrica (Asaas)<br/>ou Contas a Pagar"] -->|POST /api/integrations/fluxo-caixa| B["Fila de Aprovação<br/>(PENDING_APPROVAL)"]
    B --> C{"Revisão pelo ADM<br/>na Tela de Aprovação"}
    C -->|Edita valor, emissão,<br/>vencimento/pagamento<br/>e clica Aprovar| D["Fluxo de Caixa<br/>(cash_flow_entries)<br/>is_paid = false"]
    C -->|Rejeitar + motivo| E["Rejeitado<br/>(REJECTED)"]
    A -->|DELETE /:externalId<br/>cancelamento na origem| B
```

---

## 2. Contrato de Integração (Já Preparado no PDV Fábrica)

O **PDV Fábrica** já foi atualizado para enviar os dados necessários para a tela de aprovação **na mesma rota existente** (`POST /api/integrations/fluxo-caixa` e `DELETE /api/integrations/fluxo-caixa/:externalId`), usando `x-api-key` (`FLUXO_INTEGRATION_API_KEY`).

> **Zero mudança necessária no PDV Fábrica ao ativar a fila**: basta o backend do Financeiro passar a gravar os `POST /api/integrations/fluxo-caixa` na fila de aprovação quando `requiresApproval === true` (ou para todas as integrações). Caso prefira usar uma rota separada no futuro, o PDV Fábrica também aceita a variável opcional `FINANCEIRO_FLUXO_ENDPOINT`.

### Exemplo de Payload Enviado pelo PDV Fábrica

```json
{
  "externalId": "ASAAS_FAB:pay_084920192",
  "sourceSystem": "pdv-fabrica",
  "requiresApproval": true,
  "originEvent": "created",
  "businessUnit": "conta-fabrica",
  "pagRec": "Recebimento",
  "issueDate": "2026-12-14",
  "dueDate": "2027-01-11",
  "paymentDate": "2027-01-11",
  "nf": "1276",
  "clienteFornecedor": "Loja Recreio",
  "conta": "Clara",
  "valor": 1224.85,
  "obs": "",
  "paymentUrl": "https://www.asaas.com/b/pdf/084920192",
  "mesCompetencia": "",
  "categoria": "",
  "isEstimated": false,
  "isPaid": false
}
```

### Dicionário de Campos Recebidos

| Campo | Tipo | Novo? | Descrição |
| :--- | :--- | :---: | :--- |
| `externalId` | `string` | Não | Chave única idempotente (`ASAAS_FAB:<id>` ou `CAP:<id>`) |
| `sourceSystem` | `string` | **Sim** | Sistema de origem: `"pdv-fabrica"` ou `"contas-a-pagar"` |
| `requiresApproval` | `boolean` | **Sim** | `true` indica que deve entrar na fila de aprovação antes do fluxo |
| `originEvent` | `string` | **Sim** | `"created"` (nova emissão) ou `"updated"` (atualização via webhook Asaas) |
| `businessUnit` | `string` | Não | `"conta-fabrica"`, `"loja-taquara"`, `"conta-franqueadora"` ou `"inter"` |
| `pagRec` | `string` | Não | `"Recebimento"` ou `"Pagamento"` |
| `issueDate` | `string` (`YYYY-MM-DD`) | **Sim** | Data de emissão da cobrança/nota na origem |
| `dueDate` | `string` (`YYYY-MM-DD`) | Não | Data de vencimento / validade do boleto |
| `paymentDate` | `string` (`YYYY-MM-DD`) | Não | Data efetiva prevista de recebimento/pagamento |
| `nf` | `string` | Não | Número do pedido da fábrica ou NF |
| `clienteFornecedor` | `string` | Não | Padronizado (`"Loja Taquara"`, `"Loja Recreio"`, `"Loja Tijuca"`, etc.) |
| `conta` | `string` | Não | `"Clara"`, `"Itaú"` ou `"Inter"` |
| `valor` | `number` | Não | Valor numérico positivo |
| `obs` | `string` | Não | Observações iniciais |
| `paymentUrl` | `string` | **Sim** | Link do boleto/fatura no Asaas (útil para conferência na tela de aprovação) |
| `mesCompetencia` | `string` | Não | `"1"` a `"12"` (Taquara/Inter) ou `""` |
| `categoria` | `string` | Não | Categoria (Taquara/Inter) ou `""` |
| `isEstimated` | `boolean` | Não | Sempre `false` |
| `isPaid` | `boolean` | Não | Sempre `false` |

### Resposta Recomendada da API de Integração

```json
{
  "ok": true,
  "action": "queued",
  "approvalStatus": "PENDING_APPROVAL",
  "approvalId": 42,
  "externalId": "ASAAS_FAB:pay_084920192"
}
```

---

## 3. Modelagem de Banco de Dados Recomendada (PostgreSQL)

Recomenda-se criar uma **tabela dedicada `cash_flow_approval_queue`** em vez de misturar pendentes na `cash_flow_entries`. Motivos:
1. **Isolamento total do saldo**: nenhuma query atual de saldo projetado ou confirmado precisa ser alterada para filtrar itens não aprovados.
2. **Auditoria de edições**: permite guardar os valores **originais** enviados pela integração lado a lado com os valores **editados pelo ADM** na aprovação.
3. **Proteção contra sobrescrita por webhook**: facilita saber se o ADM alterou manualmente o lançamento aprovado.

```sql
CREATE TABLE cash_flow_approval_queue (
  id SERIAL PRIMARY KEY,
  external_id VARCHAR(120) UNIQUE NOT NULL,
  source_system VARCHAR(50) NOT NULL DEFAULT 'unknown', -- 'pdv-fabrica' | 'contas-a-pagar'
  status VARCHAR(30) NOT NULL DEFAULT 'PENDING_APPROVAL',
  -- Status: 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED' | 'CANCELLED_BY_ORIGIN'

  -- Dados atuais (editáveis pelo ADM antes de aprovar)
  business_unit VARCHAR(50) NOT NULL,
  type VARCHAR(20) NOT NULL,               -- 'Recebimento' | 'Pagamento'
  issue_date DATE,                         -- Data de emissão
  due_date DATE NOT NULL,                  -- Data de vencimento / validade
  payment_date DATE NOT NULL,              -- Data prevista de pagamento/recebimento
  invoice_number VARCHAR(100) DEFAULT '',
  contact_name VARCHAR(255) NOT NULL,
  account VARCHAR(100) DEFAULT '',
  amount NUMERIC(16,4) NOT NULL,
  notes TEXT DEFAULT '',
  payment_url TEXT DEFAULT '',
  competence_month VARCHAR(20) DEFAULT '',
  category VARCHAR(100) DEFAULT '',

  -- Snapshot original recebido da integração (para exibir "Original vs Editado")
  original_amount NUMERIC(16,4) NOT NULL,
  original_issue_date DATE,
  original_due_date DATE NOT NULL,
  original_payment_date DATE NOT NULL,

  -- Controle de divergência pós-aprovação (caso webhook traga mudança após aprovado)
  was_edited_on_approval BOOLEAN NOT NULL DEFAULT FALSE,
  has_origin_divergence BOOLEAN NOT NULL DEFAULT FALSE,
  last_origin_payload JSONB,

  -- Vínculo com o lançamento efetivado no Fluxo de Caixa
  cash_flow_entry_id INT REFERENCES cash_flow_entries(id) ON DELETE SET NULL,

  -- Auditoria da decisão
  reviewed_by VARCHAR(150),
  reviewed_at TIMESTAMP,
  rejection_reason TEXT,

  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_approval_queue_status ON cash_flow_approval_queue(status);
CREATE INDEX idx_approval_queue_source ON cash_flow_approval_queue(source_system);
```

*(Opcional)* Se quiser exibir a **data de emissão** também na tabela principal `cash_flow_entries`:
```sql
ALTER TABLE cash_flow_entries ADD COLUMN IF NOT EXISTS issue_date DATE;
```

---

## 4. Regras de Negócio e Casos de Borda (Essenciais)

### A) Quando chega `POST /api/integrations/fluxo-caixa` (Upsert por `externalId`)

| Situação atual na `cash_flow_approval_queue` | Ação recomendada no backend |
| :--- | :--- |
| **Não existe** registro com esse `externalId` | Cria novo registro com `status = 'PENDING_APPROVAL'` preenchendo os campos atuais e os campos `original_*`. Retorna `HTTP 201` (`action: "created"`, `approvalStatus: "PENDING_APPROVAL"`). |
| **Existe** e está `PENDING_APPROVAL` | Atualiza os dados (`amount`, `issue_date`, `due_date`, `payment_date`, `payment_url`, etc.) e os campos `original_*`. Retorna `HTTP 200` (`action: "updated"`, `approvalStatus: "PENDING_APPROVAL"`). |
| **Existe** e já está `APPROVED` | **Regra de ouro**: se `was_edited_on_approval = TRUE` (ADM editou valor/datas na aprovação) **ou** se `cash_flow_entries.is_paid = TRUE`, **NÃO sobrescrever** o lançamento aprovado! Apenas gravar o payload em `last_origin_payload` e marcar `has_origin_divergence = TRUE` para o ADM revisar. Se não foi editado e ainda não foi pago, pode atualizar ambos os registros. |
| **Existe** e está `REJECTED` | Não recriar nem aprovar automaticamente. Registrar em `last_origin_payload` (ou oferecer botão "Reabrir" na tela se necessário). |

### B) Quando chega `DELETE /api/integrations/fluxo-caixa/:externalId` (Cancelamento no Asaas)

| Situação atual | Ação recomendada no backend |
| :--- | :--- |
| `PENDING_APPROVAL` | Atualizar `status = 'CANCELLED_BY_ORIGIN'` (sai da lista de pendentes). |
| `APPROVED` e `is_paid = FALSE` | Remover o lançamento de `cash_flow_entries` e marcar a fila como `CANCELLED_BY_ORIGIN`. |
| `APPROVED` e `is_paid = TRUE` | **Não apagar** automaticamente do saldo confirmado. Marcar `has_origin_divergence = TRUE` com alerta *"Cobrança cancelada na origem após baixa manual"* para estorno consciente. |

### C) Ao clicar em **Aprovar** na Tela (Transação SQL)

Dentro de uma transação (`BEGIN ... COMMIT`):
1. Validar que o item está `PENDING_APPROVAL`.
2. Aplicar os valores finais enviados pelo ADM (`amount`, `issueDate`, `dueDate`, `paymentDate`, `notes`, `category`, `competenceMonth`).
3. Calcular `was_edited_on_approval` comparando os valores finais com `original_amount`, `original_issue_date`, `original_due_date` e `original_payment_date`.
4. Inserir (ou atualizar via `auto_rule = external_id`) em `cash_flow_entries` com `is_estimated = FALSE` e `is_paid = FALSE`.
5. Atualizar `cash_flow_approval_queue` com:
   - `status = 'APPROVED'`
   - `cash_flow_entry_id = <id_inserido>`
   - `reviewed_by = <usuario_logado>`
   - `reviewed_at = CURRENT_TIMESTAMP`

---

## 5. Especificação da Tela de Aprovação (UI/UX)

### 5.1 Acesso e Indicador
- Item no menu principal do Dashboard Financeiro: **Aprovações** com badge numérico vermelho/âmbar mostrando a contagem de itens `PENDING_APPROVAL` (+ badge de alerta se houver itens com `has_origin_divergence = TRUE`).

### 5.2 Filtros no Topo
- **Status**: `Pendentes` (padrão), `Aprovados`, `Rejeitados`, `Cancelados na origem`, `Divergências`.
- **Origem**: `Todos`, `PDV Fábrica (Asaas)`, `Contas a Pagar`.
- **Unidade de Negócio**: `Todas`, `Conta Fábrica`, `Loja Taquara`, `Conta Franqueadora`, `Inter`.
- **Busca rápida**: por nº do pedido/NF ou nome da loja/fornecedor.

### 5.3 Colunas da Lista de Pendentes
| Coluna | Conteúdo |
| :--- | :--- |
| **Origem** | Badge colorido (`Fábrica / Asaas` ou `Contas a Pagar`) |
| **Unidade / Tipo** | Ex.: `Conta Fábrica` • `Recebimento` (verde) ou `Pagamento` (vermelho) |
| **Pedido / NF** | Ex.: `#1276` + ícone clicável para abrir `paymentUrl` (PDF do boleto) em nova aba |
| **Cliente / Fornecedor** | Ex.: `Loja Recreio` |
| **Emissão** | `issueDate` formatado `DD/MM/YYYY` |
| **Vencimento / Validade** | `dueDate` formatado `DD/MM/YYYY` |
| **Pagamento Previsto** | `paymentDate` formatado `DD/MM/YYYY` |
| **Valor** | Formatado `R$ 1.224,85` |
| **Ações** | Botão **Revisar / Aprovar** e botão rápido **Rejeitar** |

### 5.4 Modal / Drawer "Revisar e Aprovar Lançamento"
Ao clicar em **Revisar / Aprovar**, abrir um modal limpo contendo:
1. **Cabeçalho informativo (somente leitura)**: Origem (`PDV Fábrica`), `externalId`, Unidade (`Conta Fábrica`), Tipo (`Recebimento`), Loja/Fornecedor (`Loja Recreio`), NF/Pedido (`1276`) e botão **"Abrir Boleto"** (se `paymentUrl` existir).
2. **Campos Editáveis pelo ADM**:
   - **Valor (R$)**: input numérico positivo. Se diferente de `original_amount`, exibir legenda discreta abaixo: *"Original da integração: R\$ 1.224,85"*.
   - **Data de Emissão (`issueDate`)**: date picker. Se alterada, exibir *"Original: DD/MM/YYYY"*.
   - **Data de Vencimento / Validade (`dueDate`)**: date picker. Se alterada, exibir *"Original: DD/MM/YYYY"*.
   - **Data Efetiva de Pagamento/Recebimento (`paymentDate`)**: date picker (sugestão UX: ao editar `dueDate`, perguntar ou sincronizar `paymentDate` automaticamente se o usuário ainda não editou `paymentDate` separadamente).
   - **Observações (`obs`)**: textarea opcional (ex.: motivo do ajuste de valor/data).
   - *(Para `loja-taquara` e `inter`)*: **Mês de Competência** e **Categoria**.
3. **Rodapé de Ações**:
   - **Rejeitar** (abre campo de motivo opcional e grava `REJECTED`).
   - **Aprovar e Lançar no Fluxo de Caixa** (botão primário verde — efetiva em `cash_flow_entries`).

---

## 6. Endpoints Internos Sugeridos (Frontend → Backend Financeiro)

| Método | Rota | Payload / Query | Função |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/cash-flow/approvals` | `?status=PENDING_APPROVAL&sourceSystem=&businessUnit=&q=` | Lista itens da fila + contadores por status |
| `GET` | `/api/cash-flow/approvals/count` | — | Retorna `{ pending: number, divergences: number }` para o badge do menu |
| `POST` | `/api/cash-flow/approvals/:id/approve` | `{ valor, issueDate, dueDate, paymentDate, obs, categoria?, mesCompetencia? }` | Salva edições, cria entrada em `cash_flow_entries` e marca `APPROVED` |
| `POST` | `/api/cash-flow/approvals/:id/reject` | `{ reason?: string }` | Marca como `REJECTED` com motivo e usuário |
| `POST` | `/api/cash-flow/approvals/:id/resolve-divergence` | `{ applyOriginValues: boolean }` | Aplica ou descarta divergência de webhook em item já aprovado |

---

## 7. Checklist de Go-Live (Sem Parar a Operação)

- [ ] Criar tabela `cash_flow_approval_queue` (e coluna opcional `issue_date` em `cash_flow_entries`).
- [ ] Atualizar `POST /api/integrations/fluxo-caixa` para gravar na `cash_flow_approval_queue` (upsert por `externalId`).
- [ ] Atualizar `DELETE /api/integrations/fluxo-caixa/:externalId` para cancelar na fila ou remover de `cash_flow_entries` conforme as regras da Seção 4.B.
- [ ] Implementar os endpoints internos da Seção 6 protegidos pelo login de ADM do Financeiro.
- [ ] Publicar a Tela de Aprovação com badge de pendências no menu.
- [ ] Testar ponta a ponta: emitir 1 cobrança no PDV Fábrica → confirmar entrada na fila `PENDING_APPROVAL` → editar valor/data → aprovar → validar entrada correta na aba **Conta Fábrica** do Fluxo de Caixa.
