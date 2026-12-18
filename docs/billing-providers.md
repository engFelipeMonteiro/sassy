# Provedores de Billing (Arquitetura Sassy v2.1)

A aplicação nunca conversa diretamente com SDKs ou APIs de pagamento nas rotas ou na UI. Toda integração passa pela porta `PaymentGateway` (`src/libs/server/billing/types.ts`), selecionada por `getPaymentGateway()` (`src/libs/server/billing/index.ts`) conforme `BILLING_PROVIDER` (`stripe` | `asaas`).

## 1. Catálogo Versionável no Postgres (`BIL-CAT-01`)

Os planos, preços e entitlements vivem em banco, nunca em mapas hardcoded no código:

- `public.plans`: `id`, `name`, `tier_rank` (único, usado na ordenação de assinatura efetiva e no `Menu.tsx`), `active`, `sort_order`.
- `public.plan_prices`: `id` (UUID enviado pelo checkout), `plan_id`, `provider`, `interval` (`month` | `year`), `currency` (`^[a-z]{3}$`), `amount_minor` (em centavos), `external_price_id` (opcional para Asaas), `active`. Um índice único parcial garante apenas **1 preço ativo** por `(plan_id, provider, interval, currency)`, permitindo desativar preços antigos sem quebrar assinaturas *grandfathered*.
- `public.plan_entitlements`: `(plan_id, feature_key)` → `limit_value` (verificado via `requireEntitlement()`).
- **RLS**: `SELECT` público (`anon`, `authenticated`) apenas para linhas `active = true`; escrita restrita a `service_role` / migrations.
- **Verificação Stripe**: execute `pnpm run catalog:verify` (também configurado no CI quando os segredos estão presentes) para comparar `public.plan_prices` com `stripe.prices.retrieve()`.

## 2. Concorrência de Checkout (`BIL-GW-02`)

O cliente `supabase-js`/PostgREST não mantém transações entre chamadas HTTP. Por isso:

- `public.checkout_attempts` possui índice único parcial em `(org_id) where status = 'pending'`.
- `begin_checkout_attempt(p_org_id, p_provider, p_plan_price_id)` trava a linha da organização (`FOR UPDATE`), verifica se já há assinatura vigente usando o mesmo predicado de `_org_effective_plan()` (incluindo `active + cancel_at_period_end` dentro do período pago), abandona travas vencidas e retorna o `external_ref` anterior.
- **Stripe**: expira sessões `cs_` ainda `open` (`checkout.sessions.expire`), aborta com `409` se já `complete` e define `expires_at` de 30 min.
- **Asaas**: verifica via `fetchSubscription` antes de chamar `DELETE` em assinatura `incomplete` anterior (abortando com `409` se já paga), omite `callback` em `localhost` e preserva o trial ativo (`nextDueDate = max(hoje_sp, data_sp(trial_ends_at))` em `America/Sao_Paulo`, **Decisão `2B`**).

## 3. Adapters Disponíveis

### `StripeGateway` (`src/libs/server/billing/stripe.ts`)

- Capacidades: `hostedCheckout: true`, `hostedPortal: true`, `inAppCancel: false`, `inAppPlanChange: false`, `invoiceLink: false`, `requiresTaxId: false`, `supportedMethods: ["card"]`.
- `pendingInvoiceUrl` é **sempre** suprimido pela API quando `capabilities.invoiceLink === false`.
- Webhook canônico: `POST /api/v1/payments/webhooks/stripe` (alias legado `/api/v1/payments/webhooks` mantido por uma versão).

### `AsaasGateway` v3 (`src/libs/server/billing/asaas.ts`)

- Capacidades: `hostedCheckout: false`, `hostedPortal: false`, `inAppCancel: true`, `inAppPlanChange: true`, `invoiceLink: true`, `requiresTaxId: true`, `supportedMethods: ["card", "pix", "boleto"]`.
- **CPF/CNPJ (LGPD — `DOM-ORG-01.4`)**: armazenado em `public.org_billing_profiles` (`SELECT` somente para `owner`/`admin`) via `PUT /api/v1/orgs/billing-profile` (suporta CNPJ alfanumérico `IN RFB 2.229/2024`). Nunca utiliza `organizations.cnpj` do trial automaticamente.
- **Troca de plano (`changePlan` — Decisão `1A`)**:
  - **Downgrade**: agendado para o próximo ciclo (`scheduled_plan_price_id`, `updatePendingPayments: true` apenas se todas as faturas `PENDING` forem futuras) mantendo `externalReference = "${orgId}:${newPrice.id}"`.
  - **Upgrade**: cobra a diferença pró-rata via cobrança avulsa (`POST /v3/payments`, `externalReference = "upgrade:${orgId}:${subId}:${newPrice.id}"`) e **só promove o plano após confirmação no webhook** (`PAYMENT_CONFIRMED` / `PAYMENT_RECEIVED`). Micro-diferenças `< R$ 5,00` (`500` centavos) são dispensadas e aplicadas imediatamente.
- **Cancelamento (`cancelSubscription`)**: `hasOverdueDebt` é sempre calculado no servidor. Sem dívida `OVERDUE`: `DELETE /v3/subscriptions/{id}` (mantendo `active + cancel_at_period_end = true` até `current_period_end`). Com dívida: grava `inactivation_reason = 'user_cancel'` e chama `PUT status: "INACTIVE"`.
- **Tabela de decisão ordenada (`fetchSubscription` — `BIL-GW-03.3`, primeira linha vence)**:
  1. Deletada / `404` com período pago vigente → `active` + `cancelAtPeriodEnd: true`.
  2. Deletada / `404` / `EXPIRED` sem período pago vigente → `canceled`.
  3. Estorno / chargeback sem pagamento posterior → `canceled`.
  4. `INACTIVE`: (4a) com `OVERDUE` → `paused` (`pendingInvoiceUrl` da mais antiga); (4b) sem `OVERDUE` e `inactivation_reason = 'dunning'` → **reativa no Asaas** (`PUT status: "ACTIVE"`) e limpa motivo → `active`; (4c) `user_cancel` → `active + cancelAtPeriodEnd: true` se vigente, senão `canceled`.
  5. Qualquer `OVERDUE` → `past_due`.
  6. Ciclo corrente pago (ignorando `PENDING` futura pré-gerada até 40 dias antes) → `active`.
  7. Apenas `PENDING` / `AWAITING_RISK_ANALYSIS` → `incomplete`.
- Webhook canônico: `POST /api/v1/payments/webhooks/asaas` (autenticado por `asaas-access-token` via `timingSafeEqual` e validação opcional de `ASAAS_ACCOUNT_ID`).

## 4. Pipeline de Webhooks, Outbox e Reconciliação (`BIL-WH-01`, `BIL-REC-01`)

1. Validação criptográfica/token (`401` se inválido).
2. `claim_billing_event` persiste o envelope verificado em `public.billing_events` (`500` **apenas** se o claim no banco falhar).
3. Após o claim, a rota **sempre** retorna `HTTP 200 OK` (`{ received: true }`), mesmo quando plano/org não são encontrados ou ocorre erro transitório: o evento fica em `status = 'failed'` com backoff exponencial até `MAX_WEBHOOK_ATTEMPTS = 10` (dead-letter + alerta em seguida).
4. `apply_subscription_snapshot` executa atomicamente upsert + manutenção de `past_due_since` + detecção de 2ª assinatura ativa + enfileiramento em `public.domain_outbox` (`dedupe_key` único impede e-mail duplicado entre `PAYMENT_CONFIRMED` e `PAYMENT_RECEIVED`).
5. **Rotas Cron** (autenticadas com `Authorization: Bearer ${CRON_SECRET}`):
   - `POST /api/v1/cron/process-billing`: reprocessa `billing_events` falhos/travados (> 5 min), consome `domain_outbox`, monitora saúde do Asaas e retorna métricas operacionais.
   - `POST /api/v1/cron/reconcile-billing`: (1) reconcilia todas as assinaturas não terminais, (2) inativa por `dunning` no Asaas após `billing_settings.past_due_grace_days`, (3) expira `checkout_attempts` e assinaturas `incomplete` antigas (`incomplete_ttl_days`).

## 5. Runbook Operacional (`OPS-MON-01`) — Fila de Webhooks Asaas Pausada

O Asaas pausa a fila de webhooks após 15 falhas consecutivas e descarta eventos retidos por mais de 14 dias.

Quando o cron registrar `[CRITICAL][OPS-MON-01][asaas-webhooks]` ou enfileirar `billing.webhook_interrupted`:

1. Identifique e corrija a causa raiz (URL incorreta, erro `500` no banco, token `ASAAS_WEBHOOK_TOKEN` divergente ou indisponibilidade).
2. Confirme que `POST /api/v1/payments/webhooks/asaas` está respondendo `200` com token válido e `401` com token inválido.
3. Reative manualmente a fila via painel Asaas **ou** via API:
   ```bash
   curl -X PUT "https://api.asaas.com/v3/webhooks/<WEBHOOK_ID>" \
     -H "access_token: $ASAAS_API_KEY" \
     -H "User-Agent: Sassy-SaaS/2.1" \
     -H "Content-Type: application/json" \
     -d '{ "interrupted": false }'
   ```
4. Execute `POST /api/v1/cron/reconcile-billing` para reconciliar imediatamente quaisquer assinaturas que tenham mudado durante a interrupção.

## 6. Trial por CNPJ

O trial de 7 dias não é mais controlado por `HAS_FREE_TRIAL`. Ele é ativado via `POST /api/v1/orgs/trial` usando CNPJ numérico ou alfanumérico (`trial_claims` único, sem preencher `org_billing_profiles` automaticamente). Suporte auditado pode liberar disputas com a RPC `public.release_trial_claim(p_cnpj, p_reason)` (`service_role`).
