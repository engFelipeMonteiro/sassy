# Referência Técnica: API Asaas v3 para Assinaturas SaaS B2B Multi-Tenant

Referência técnica verificada na documentação oficial da **API Asaas v3** (`docs.asaas.com`), adaptada para o boilerplate **Sassy** (Next.js / TypeScript / Supabase multi-tenant por `organization_id`).

---

## 1. Ambientes e Autenticação

### URLs Base da API REST

- **Produção:** `https://api.asaas.com/v3`
- **Sandbox:** `https://api-sandbox.asaas.com/v3`

> [!NOTE]
> A URL legada `https://sandbox.asaas.com/api/v3` foi substituída por `https://api-sandbox.asaas.com/v3` para chamadas REST. Porém, as **páginas web hospedadas** voltadas ao navegador do pagador (faturas e checkouts) permanecem sob `https://www.asaas.com/...` (Produção) e `https://sandbox.asaas.com/...` (Sandbox).
> Cada ambiente exige sua própria API Key (`$aact_...`). Cruzar chaves entre Sandbox e Produção retorna `HTTP 401 Unauthorized`.

### Headers Obrigatórios

```http
Content-Type: application/json
Accept: application/json
access_token: $aact_SUA_API_KEY
User-Agent: Sassy-SaaS/2.0
```

- **`access_token`**: Header proprietário do Asaas (não utiliza `Authorization: Bearer`). Obrigatório em todas as requisições.
- **`User-Agent`**: **Estritamente obrigatório na v3** para contas raiz criadas a partir de 13/06/2024. Requisições sem `User-Agent` (ou com defaults bloqueados por WAF) falham. Defina sempre um identificador explícito da aplicação (ex.: `Sassy-SaaS/2.0`).

---

## 2. Clientes (`POST /v3/customers` e `GET /v3/customers`)

### Regras e Campos de `POST /v3/customers`

- **`name`** (`string`, **obrigatório**): Nome ou Razão Social da organização/cliente.
- **`cpfCnpj`** (`string`, **obrigatório já na criação do cliente** para clientes brasileiros; só pode ser omitido se `foreignCustomer: true`):
  - Aceita **CPF** (`11` dígitos) e **CNPJ** (`14` caracteres), com ou sem máscara.
  - **CNPJ Alfanumérico (IN RFB 2.229/2024):** A API do Asaas suporta o padrão de CNPJ alfanumérico vigente desde julho/2026, onde os **12 primeiros caracteres são alfanuméricos** (`[0-9A-Z]{12}`) e os **2 últimos dígitos verificadores são numéricos** (`[0-9]{2}`).
  - **Cuidado na sanitização TypeScript:** Nunca remova letras com `.replace(/\D/g, "")` ao lidar com CNPJ; remova apenas separadores (`[.\-/\s]`) e normalize com `.toUpperCase()`.
- **`email`** (`string`, opcional): E-mail principal do cliente (usado pelo Asaas se notificações estiverem ativas). Aceita também `additionalEmails` (lista separada por vírgula).
- **`externalReference`** (`string`, opcional): Identificador interno do tenant no SaaS (ex.: `orgId`). Permite busca idempotente via `GET /v3/customers?externalReference={orgId}` ou `GET /v3/customers?cpfCnpj={taxId}` antes de criar um novo cliente.
- **`notificationDisabled`** (`boolean`, opcional, default `false`):
  - `true`: Desativa e-mails/SMS/WhatsApp automáticos do Asaas (recomendado quando o SaaS gerencia a própria régua transacional).
  - `false`: Usa o envio gratuito de fatura/boleto/Pix do próprio Asaas.
- Campos opcionais úteis para B2B: `mobilePhone`, `phone`, `postalCode`, `address`, `addressNumber`, `complement`, `province`, `municipalInscription`, `stateInscription`, `observations`, `groupName`, `company`.

### Exemplo Confirmado — Request e Response (`POST /v3/customers`)

```json
// Request
{
  "name": "Empresa Exemplo Ltda",
  "cpfCnpj": "AB123456000189",
  "email": "financeiro@exemplo.com.br",
  "mobilePhone": "11999999999",
  "externalReference": "9f8c7b6a-1111-2222-3333-444455556666",
  "notificationDisabled": true
}

// Response (HTTP 200)
{
  "object": "customer",
  "id": "cus_000005821234",
  "dateCreated": "2026-06-06",
  "name": "Empresa Exemplo Ltda",
  "email": "financeiro@exemplo.com.br",
  "phone": null,
  "mobilePhone": "11999999999",
  "cpfCnpj": "AB123456000189",
  "postalCode": null,
  "address": null,
  "addressNumber": null,
  "complement": null,
  "province": null,
  "city": null,
  "state": null,
  "country": "BRASIL",
  "externalReference": "9f8c7b6a-1111-2222-3333-444455556666",
  "notificationDisabled": true,
  "additionalEmails": null,
  "municipalInscription": null,
  "stateInscription": null,
  "observations": null,
  "groupName": null,
  "company": null,
  "foreignCustomer": false
}
```

---

## 3. Assinaturas e Fluxo de Checkout Hospedado

### Comparativo Oficial das 3 Opções

| Critério | Opção A: `POST /v3/subscriptions` + `GET .../payments` (`invoiceUrl`) | Opção B: `POST /v3/paymentLinks` (`chargeType: "RECURRENT"`) | Opção C: `POST /v3/checkouts` (`chargeTypes: ["RECURRENT"]`) |
| :--- | :--- | :--- | :--- |
| **Vínculo com `customer` (`cus_...`)** | **Sim** (`customer` obrigatório, 1:1 com a organização) | **Não** (pagador preenche dados na tela; cria clientes duplicados) | **Sim** (aceita `customer: "cus_..."` **ou** `customerData`, nunca ambos) |
| **Meios de pagamento na recorrência** | **Todos**: `UNDEFINED` (cliente escolhe Pix, Boleto ou Cartão na fatura), `CREDIT_CARD`, `PIX`, `BOLETO` | `UNDEFINED`, `BOLETO`, `CREDIT_CARD`, `PIX` | **Apenas `["CREDIT_CARD"]`** quando `chargeTypes` contém `"RECURRENT"` (não suporta Pix nem Boleto recorrentes) |
| **Tokenização automática do Cartão** | **Sim**: criando com `billingType: "CREDIT_CARD"` (sem `creditCard`) ou `"UNDEFINED"`, ao pagar a 1ª `invoiceUrl` com cartão, o Asaas tokeniza para ciclos futuros | Sim (cartão) | **Sim** (debita automaticamente ciclos seguintes) |
| **Poluição por abandono** | **Sim**: cria `sub_...` (`ACTIVE`) e 1ª `pay_...` (`PENDING`) antes de pagar; exige limpeza/cancelamento ao iniciar novo checkout | Não cria assinatura até pagar | **Não**: sessão expira sozinha (`minutesToExpire` -> `CHECKOUT_EXPIRED`); `sub_...` nasce só após pagamento (`SUBSCRIPTION_CREATED`) |
| **Redirect pós-pagamento (`callback`)** | Sim (`callback: { successUrl, autoRedirect }`) | Sim (`callback: { successUrl, autoRedirect }`) | Sim (`callback: { successUrl, cancelUrl, expiredUrl }`) |
| **URL retornada** | `payment.invoiceUrl` (`https://www.asaas.com/i/...`) | `paymentLink.url` | `https://asaas.com/checkoutSession/show?id={id}` (Prod) / `https://sandbox.asaas.com/checkoutSession/show?id={id}` (Sandbox) |

### Decisão Arquitetural Recomendada para SaaS B2B

1. **Descartar Opção B (`/v3/paymentLinks`):** Não aceita `customer` pré-vinculado (`cus_...`), gerando clientes duplicados e quebrando o vínculo 1:1 com `billing_customers`.
2. **Adotar Opção A (`POST /v3/subscriptions` + `GET /v3/subscriptions/{id}/payments`) como fluxo principal:**
   - Suporta **Pix, Boleto e Cartão de Crédito** (`billingType: "UNDEFINED"` ou método escolhido pelo cliente), essencial para SaaS B2B no Brasil.
   - Mantém segurança **PCI-compliant** sem trafegar dados de cartão no servidor Next.js (o pagador insere cartão/Pix/boleto na `invoiceUrl` hospedada pelo Asaas).
   - **Regra crítica:** Embora o Asaas retorne `subscription.status = "ACTIVE"` na criação, o banco do SaaS deve persistir inicialmente como **`incomplete`** e só promover para `active` após receber `PAYMENT_CONFIRMED` ou `PAYMENT_RECEIVED` no webhook. Caso a org inicie outro checkout com uma assinatura ainda `incomplete`, o backend deve chamar `DELETE /v3/subscriptions/{oldSubId}` antes de criar a nova.
3. **Observação sobre Opção C (`/v3/checkouts`):** Só faz sentido caso o produto restrinja pagamentos recorrentes exclusivamente a cartão de crédito. Em `/v3/checkouts`, `subscription.nextDueDate` exige formato `YYYY-MM-DD HH:mm:ss` e o endpoint devolve apenas `{ "id": "uuid" }` (a assinatura é correlacionada depois via webhook `SUBSCRIPTION_CREATED` / `CHECKOUT_PAID`).

---

### Detalhamento Completo de `POST /v3/subscriptions`

#### Campos da Requisição (Fluxo Hospedado PCI-Safe)

- `customer` (`string`, **obrigatório**): ID do cliente (`cus_...`).
- `billingType` (`string`, **obrigatório**): `"UNDEFINED"` (habilita Pix, Boleto e Cartão na fatura conforme métodos ativos na conta), `"CREDIT_CARD"`, `"PIX"`, `"BOLETO"`.
- `value` (`number`, **obrigatório**): Valor decimal da cobrança por ciclo (ex.: `199.90`, obtido a partir de `amount_minor / 100`).
- `nextDueDate` (`string`, **obrigatório**): Vencimento da **primeira cobrança** no formato `YYYY-MM-DD`.
  - **Janela de geração de cobranças:** Por padrão, o Asaas gera faturas filhas até **40 dias antes** do `nextDueDate` (configurável na conta para `14` ou `7` dias; até `30` dias em ciclos semanal/quinzenal). Quando `nextDueDate` está dentro dessa janela (ex.: data de hoje), a 1ª cobrança já nasce e aparece em `GET /v3/subscriptions/{id}/payments`. Se `nextDueDate` for superior à janela (ex.: trial longo), `/payments` retorna lista vazia até entrar na janela.
- `cycle` (`string`, **obrigatório**): `"WEEKLY"`, `"BIWEEKLY"`, `"MONTHLY"`, `"BIMONTHLY"`, `"QUARTERLY"`, `"SEMIANNUALLY"`, `"YEARLY"`.
- `description` (`string`, opcional): Descrição exibida na fatura.
- `externalReference` (`string`, opcional): Referência interna (ex.: `orgId` ou `orgId:planId`), propagada às cobranças geradas.
- `endDate` (`string`, opcional): Data limite `YYYY-MM-DD`.
- `maxPayments` (`integer`, opcional): Quantidade máxima de cobranças.
- `discount` (`object`, opcional): `{ "value": 10, "dueDateLimitDays": 0, "type": "FIXED" | "PERCENTAGE" }`.
- `interest` (`object`, opcional): `{ "value": 1.0 }` (juros % ao mês).
- `fine` (`object`, opcional): `{ "value": 2.0, "type": "FIXED" | "PERCENTAGE" }` (multa por atraso).
- `callback` (`object`, opcional):
  ```json
  {
    "successUrl": "https://app.seudominio.com.br/payments?status=success",
    "autoRedirect": true
  }
  ```
  *(Também aceita `pixAutomaticAuthorizationMode`: `"DISABLED" | "OPTIONAL" | "REQUIRED"`).*

#### Formato Exato da Resposta (`POST /v3/subscriptions` e `GET /v3/subscriptions/{id}`)

> [!IMPORTANT]
> O objeto `subscription` **não** contém `invoiceUrl`. Após criar a assinatura, o adapter deve consultar `GET /v3/subscriptions/{id}/payments` para obter `data[0].invoiceUrl`.

```json
{
  "object": "subscription",
  "id": "sub_000005401844",
  "dateCreated": "2026-06-06",
  "customer": "cus_000005821234",
  "paymentLink": null,
  "value": 199.90,
  "nextDueDate": "2026-06-06",
  "cycle": "MONTHLY",
  "description": "Plano Pro - Sassy",
  "billingType": "UNDEFINED",
  "deleted": false,
  "status": "ACTIVE",
  "externalReference": "9f8c7b6a-1111-2222-3333-444455556666:pro",
  "sendPaymentByPostalService": false,
  "maxPayments": null,
  "endDate": null,
  "discount": null,
  "interest": null,
  "fine": null,
  "split": null
}
```

---

## 4. Status da Assinatura vs Status das Cobranças

### Status em `GET /v3/subscriptions/{id}` (`subscription.status`)

- `"ACTIVE"`: Agendador de recorrência ativo (continua gerando faturas).
- `"INACTIVE"`: Recorrência suspensa/pausada manualmente (não gera novas faturas).
- `"EXPIRED"`: Atingiu `endDate` ou `maxPayments`.

### Status em `GET /v3/subscriptions/{id}/payments` (`payment.status`)

- `"PENDING"`: Aguardando pagamento (ainda não venceu).
- `"CONFIRMED"`: Pago/autorizado pelo cliente, aguardando liquidação na conta Asaas (comum no **Cartão de Crédito**, onde `CONFIRMED` ocorre na hora e `RECEIVED` chega ~30 dias depois).
- `"RECEIVED"`: Liquidado e disponível na conta Asaas (imediato no Pix; D+1 no Boleto; D+30 no Cartão).
- `"RECEIVED_IN_CASH"`: Baixa manual fora do sistema bancário.
- `"OVERDUE"`: Cobrança vencida e não paga.
- `"AWAITING_RISK_ANALYSIS"`: Transação de cartão em análise antifraude.
- `"REFUNDED"` / `"REFUND_REQUESTED"` / `"REFUND_IN_PROGRESS"`: Estorno.
- `"CHARGEBACK_REQUESTED"` / `"CHARGEBACK_DISPUTE"` / `"AWAITING_CHARGEBACK_REVERSAL"`: Chargeback.
- `"DUNNING_REQUESTED"` / `"DUNNING_RECEIVED"`: Negativação/recuperação.

### Comportamento Crítico na Inadimplência (`OVERDUE`)

> [!WARNING]
> **No Asaas, uma assinatura cuja cobrança ficou `OVERDUE` (ou teve captura de cartão recusada) CONTINUA com `subscription.status = "ACTIVE"`** e continuará gerando novas faturas nos ciclos seguintes.

Portanto, o estado real de acesso no banco (`active` vs `past_due` vs `incomplete` vs `canceled`) **nunca deve ser lido apenas de `subscription.status`**: ele deve cruzar `subscription` com `GET /v3/subscriptions/{id}/payments`. Ao fim do período de carência (*grace period*) de inadimplência, o backend deve chamar `PUT /v3/subscriptions/{id}` com `{ "status": "INACTIVE" }` para interromper a geração contínua de faturas.

---

## 5. Troca de Plano, Cartão e Cancelamento

### Upgrade / Downgrade (`PUT /v3/subscriptions/{id}`)

```json
{
  "value": 399.90,
  "cycle": "MONTHLY",
  "description": "Plano Pro - Sassy",
  "updatePendingPayments": true
}
```

- **Sem proration nativo:** O Asaas não calcula rateio proporcional de dias automaticamente.
- **`updatePendingPayments: false` (default):** Atualiza apenas cobranças futuras ainda não geradas. Como o Asaas pré-gera a próxima fatura até 40 dias antes do vencimento, quase sempre já existe uma fatura `PENDING` do próximo ciclo.
- **`updatePendingPayments: true`:** Atualiza também as cobranças `PENDING` já pré-geradas com o novo valor.

### Troca de Cartão (`PUT /v3/subscriptions/{id}/creditCard`)

- Aceita `{ "creditCardToken": "...", "remoteIp": "..." }` para substituir o cartão sem cobrança imediata e atualizar cobranças pendentes vinculadas. Alternativamente, o usuário pode quitar/atualizar diretamente na `invoiceUrl` da cobrança `PENDING`/`OVERDUE`.

### Cancelamento: `DELETE /v3/subscriptions/{id}` vs `PUT` `status: "INACTIVE"`

1. **`DELETE /v3/subscriptions/{id}` (Remoção definitiva):**
   - Dispara `SUBSCRIPTION_DELETED`.
   - **Cancela/remove automaticamente todas as cobranças `PENDING` e `OVERDUE`** da assinatura; mantém apenas cobranças já pagas (`CONFIRMED` / `RECEIVED`).
   - Irreversível para o mesmo `sub_...`.
2. **`PUT /v3/subscriptions/{id}` com `{ "status": "INACTIVE" }` (Inativação):**
   - Dispara `SUBSCRIPTION_INACTIVATED`.
   - Para de gerar faturas futuras, **mas preserva cobranças `PENDING` e `OVERDUE` existentes**.
   - Reativável via `PUT /v3/subscriptions/{id}` com `{ "status": "ACTIVE", "nextDueDate": "YYYY-MM-DD" }`.
3. **Implementando `cancel_at_period_end` (acesso até o fim do ciclo pago):**
   - O Asaas não possui parâmetro nativo `cancel_at_period_end: true`.
   - **Para assinante adimplente:** Chame `DELETE /v3/subscriptions/{id}` imediatamente (removendo a fatura `PENDING` já pré-gerada para o próximo mês) e mantenha no banco local `status = 'active'` com `cancel_at_period_end = true` até `current_period_end`.
   - **Para assinante inadimplente com dívida `OVERDUE` a cobrar:** Não use `DELETE` (apagaria a fatura vencida); use `PUT /v3/subscriptions/{id}` com `{ "status": "INACTIVE" }`.

---

## 6. Webhooks do Asaas

### Autenticação, Status HTTP e Retries

- **Autenticação:** Header `asaas-access-token` comparado em tempo constante (`crypto.timingSafeEqual`) com `ASAAS_WEBHOOK_TOKEN`. Nunca utilize a API Key principal como token de webhook.
- **Status HTTP obrigatório:** O Asaas exige estritamente **`HTTP 200 OK`**. Respostas `201 Created` ou `204 No Content` contam como **falha**.
- **Retries e Fila Pausada:** Em falhas, o Asaas executa **15 tentativas** com backoff progressivo (`0s`, `30s`, `1min`, `3m30s`, `5min`, ..., até `3h`). Na 15ª falha consecutiva, **a fila inteira de webhooks é interrompida/pausada**. Eventos retidos em fila pausada por mais de **14 dias** são descartados permanentemente. A reativação é feita via painel ou `PUT /v3/webhooks/{id}` (`{ "interrupted": false }`).
- **Idempotência:** Entrega *at-least-once*. Deduplicar pelo campo raiz `id` do evento (ex.: `evt_05b708f961d739ea7eba7e4db318f621&368604920`).

### Payload JSON Exato — Eventos `PAYMENT_*`

```json
{
  "id": "evt_05b708f961d739ea7eba7e4db318f621&368604920",
  "event": "PAYMENT_CONFIRMED",
  "dateCreated": "2026-06-19 14:30:00",
  "account": {
    "id": "47ed0d25-f9fb-4b35-b23a-d8895caf92b7",
    "ownerId": null
  },
  "payment": {
    "object": "payment",
    "id": "pay_080225913252",
    "dateCreated": "2026-06-06",
    "customer": "cus_000005913252",
    "subscription": "sub_000005401844",
    "installment": null,
    "paymentLink": null,
    "dueDate": "2026-06-19",
    "originalDueDate": "2026-06-19",
    "value": 199.90,
    "netValue": 194.12,
    "billingType": "CREDIT_CARD",
    "status": "CONFIRMED",
    "description": "Plano Pro - Sassy",
    "externalReference": "9f8c7b6a-1111-2222-3333-444455556666:pro",
    "confirmedDate": "2026-06-19",
    "paymentDate": "2026-06-19",
    "clientPaymentDate": "2026-06-19",
    "creditDate": "2026-07-19",
    "estimatedCreditDate": "2026-07-19",
    "invoiceUrl": "https://www.asaas.com/i/080225913252",
    "bankSlipUrl": null,
    "invoiceNumber": "00001234",
    "deleted": false,
    "anticipated": false,
    "anticipable": true
  }
}
```

### Payload JSON Exato — Eventos `SUBSCRIPTION_*`

O objeto vem na chave raiz `"subscription"`:

```json
{
  "id": "evt_6561b631fa5580caadd00bbe3b858607&9193",
  "event": "SUBSCRIPTION_CREATED",
  "dateCreated": "2026-06-06 11:11:04",
  "account": {
    "id": "47ed0d25-f9fb-4b35-b23a-d8895caf92b7",
    "ownerId": null
  },
  "subscription": {
    "object": "subscription",
    "id": "sub_m5gdy1upm25fbwgx",
    "dateCreated": "2026-06-06",
    "customer": "cus_000000008773",
    "paymentLink": null,
    "value": 199.90,
    "nextDueDate": "2026-07-06",
    "cycle": "MONTHLY",
    "description": "Plano Pro - Sassy",
    "billingType": "UNDEFINED",
    "deleted": false,
    "status": "ACTIVE",
    "externalReference": "9f8c7b6a-1111-2222-3333-444455556666:pro",
    "sendPaymentByPostalService": false,
    "discount": null,
    "fine": null,
    "interest": null,
    "split": null
  }
}
```

*(Para `/v3/checkouts`, eventos `CHECKOUT_*` trazem a chave raiz `"checkout"`).*

### Eventos Relevantes do Ciclo de Vida SaaS

- **Assinaturas (`SUBSCRIPTION_*`):** `SUBSCRIPTION_CREATED`, `SUBSCRIPTION_UPDATED`, `SUBSCRIPTION_INACTIVATED`, `SUBSCRIPTION_DELETED`.
- **Cobranças (`PAYMENT_*`):**
  - `PAYMENT_CREATED`, `PAYMENT_UPDATED` (útil para capturar a `invoiceUrl` da nova fatura pré-gerada);
  - `PAYMENT_CONFIRMED` (liberar/renovar acesso no cartão/boleto antes da liquidação D+30);
  - `PAYMENT_RECEIVED` (liberar/renovar acesso no Pix ou liquidação final);
  - `PAYMENT_CREDIT_CARD_CAPTURE_REFUSED` (alerta de falha no cartão);
  - `PAYMENT_AWAITING_RISK_ANALYSIS`, `PAYMENT_APPROVED_BY_RISK_ANALYSIS`, `PAYMENT_REPROVED_BY_RISK_ANALYSIS`;
  - `PAYMENT_OVERDUE` (transiciona assinatura para `past_due` e inicia janela de carência);
  - `PAYMENT_REFUNDED`, `PAYMENT_PARTIALLY_REFUNDED`, `PAYMENT_CHARGEBACK_REQUESTED` (suspender/revogar acesso);
  - `PAYMENT_DELETED`, `PAYMENT_RESTORED`.

---

## 7. Checklist das 7 Principais Armadilhas ("Gotchas") do Asaas

1. **`PAYMENT_CONFIRMED` vs `PAYMENT_RECEIVED`:** Cartão dispara `PAYMENT_CONFIRMED` na hora e `PAYMENT_RECEIVED` ~30 dias depois; Pix dispara direto `PAYMENT_RECEIVED`. Trate ambos como quitação idempotente da competência.
2. **Validação estrita de domínio em `callback.successUrl`:** A URL deve pertencer exatamente ao domínio cadastrado em *Configurações da Conta -> Informações Comerciais* no painel Asaas. Enviar `http://localhost:3000` retorna `HTTP 400`. **Mitigação:** omitir `callback` automaticamente quando `NEXT_PUBLIC_PROJECT_URL` apontar para `localhost` ou `127.0.0.1` (ou usar túnel com domínio registrado no Sandbox).
3. **Webhook exige `HTTP 200`:** Retornar `201` ou `204` conta como erro e pode pausar a fila após 15 falhas.
4. **Faturas pré-geradas 40 dias antes:** Logo após o 1º pagamento mensal, a 2ª fatura já existe como `PENDING`. Não trate `PENDING` futuro como inadimplência; em upgrades envie `updatePendingPayments: true`; em cancelamento adimplente use `DELETE /v3/subscriptions/{id}` para apagar essa fatura futura.
5. **`subscription.status` continua `ACTIVE` mesmo `OVERDUE` ou sem 1º pagamento:** Nunca libere acesso olhando apenas `subscription.status === "ACTIVE"`; derive o estado sempre cruzando as cobranças em `GET /v3/subscriptions/{id}/payments`.
6. **`cpfCnpj` obrigatório + CNPJ alfanumérico:** Diferente do Stripe, o cliente Asaas exige CPF ou CNPJ válido (`[0-9A-Z]{12}[0-9]{2}` para CNPJ) antes de criar o checkout.
7. **Sem Billing Portal hospedado:** A UI do SaaS deve suportar exibição da `pendingInvoiceUrl` da fatura atual + ações in-app de troca de plano e cancelamento quando `capabilities.hostedPortal === false`.
