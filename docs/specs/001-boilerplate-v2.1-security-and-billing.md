# Spec 001 — Sassy v2.1: Base Boilerplate Segura e Billing Desacoplado

- **Versão:** `2.1` (revisão auditada sobre a `2.0`)
- **Repositório:** `engFelipeMonteiro/sassy`
- **Baseline:** branch `feat/orgs-rls-security` @ `76148c0` (PR #1, ainda não mergeado em `main`)
- **Alvo:** Base Boilerplate `v2.1` (Multi-Tenant Security-by-Design + Gateway-Agnostic Billing)
- **Referência Complementar:** [Referência API Asaas v3](../asaas-api-v3-reference.md)

## Convenções e Invariantes Globais

1. **Rastreabilidade de Auditoria:** Todo requisito possui identificador único (`SEC-*`, `DOM-*`, `BIL-*`, `OPS-*`), evidência verificada no código (`Achado no baseline`), especificação normativa (`Requisito`) e cobertura automatizada (`Verificação` em `AUD-TST-*`).
2. **Invariante de Atomicidade (PostgREST / `supabase-js`):** O cliente `supabase-js` sobre PostgREST **não** oferece transação aberta entre múltiplas chamadas HTTP. Portanto, qualquer operação descrita como atômica, protegida contra corrida ou dependente de lock **DEVE** ser implementada como **uma única RPC `SECURITY DEFINER`** no Postgres ou garantida por **constraint / índice único parcial**. Locks transacionais de Postgres (`pg_advisory_xact_lock`, `SELECT ... FOR UPDATE`) jamais devem ser usados para proteger chamadas HTTP externas após o término da RPC.
3. **Invariante de Privilégio Mínimo (Default-Deny SQL):** Todas as funções SQL usam `set search_path = ''` e nomes totalmente qualificados (`public.*`, `auth.*`, `pg_catalog.*`). Toda tabela e função no schema `public` deve receber `revoke all ... from public, anon, authenticated;` antes de receber apenas os `grant` mínimos necessários.
4. **Estratégia de Migration (Decisão Homologada `4B`):** Como o PR #1 (`feat/orgs-rls-security`) ainda não foi mergeado em `main` e nenhum banco de produção depende de `20261217000000`, as migrations da Fase 1 são **reescritas de forma limpa por domínio in-place** antes do merge em `main`, eliminando estados históricos vulneráveis do boilerplate.

---

## 1. Segurança de Banco de Dados e RLS (`SEC-DB-*`)

### `SEC-DB-01` (Alta) — Fechar vazamento de privilégio `anon` em RPCs e bypass `auth.uid() is null`

- **Achado no baseline:** Em `supabase/migrations/20261217000000_orgs_memberships_subscriptions.sql:134`, `org_plan(p_org_id)` ignora a validação de membro quando `auth.uid() is null`, assumindo chamada exclusiva do servidor. Porém, os *default privileges* do Supabase concedem `EXECUTE` em funções novas do schema `public` para `anon`, e as linhas `157–159` e `268` revogam apenas `from public` (mantendo o grant de `anon` em `is_org_member`, `has_org_role`, `org_plan` e `create_organization`). Já `claim_trial` (`linha 210`) e `rate_limit_hit` (`20261217010000_rate_limits.sql:40`) revogam `from public, anon, authenticated`.
- **Requisito:**
  1. Revogar explicitamente `EXECUTE` de `public, anon` em `public.is_org_member(uuid)`, `public.has_org_role(uuid, public.org_role[])`, `public.org_plan(uuid)` e `public.create_organization(text)`.
  2. Em `public.org_plan(p_org_id uuid)`, substituir `if auth.uid() is not null` por `if coalesce(auth.role(), '') <> 'service_role' and not public.is_org_member(p_org_id) then raise exception 'not a member of this organization' using errcode = '42501'; end if;`.
  3. Documentar na suíte `pgTAP` (`AUD-TST-01`) que, como superuser/`postgres` possui `auth.role()` nulo, todo teste de `anon`, `authenticated` ou `service_role` deve executar `set local role ...` e `set local request.jwt.claims = ...`.
- **Verificação:** `AUD-TST-01` (células de `anon`, não-membro e `service_role` em `org_plan` e `create_organization`).

### `SEC-DB-02` (Média) — Enforcement de Paywall no RLS sem exceções (`_org_effective_plan` + `org_has_access`)

- **Achado no baseline:** O bloqueio de org expirada existe apenas no redirect de `src/app/(frontend)/dashboard/page.tsx:13`. O template de RLS em `20261217000000_orgs_memberships_subscriptions.sql:328-339` usa uma única policy `for all` checando apenas `public.is_org_member(org_id)`. Além disso, como o Postgres não garante ordem de avaliação de `A AND B` em predicados RLS, usar `org_plan()` (que executa `RAISE EXCEPTION 42501` para não-membros) dentro de policies pode abortar `UPDATE`/`DELETE` legítimos ao avaliar linhas de outras orgs.
- **Requisito:**
  1. Criar função interna `public._org_effective_plan(p_org_id uuid)` (`STABLE SECURITY DEFINER`, `set search_path = ''`) contendo toda a lógica de `SEC-DB-03`, **sem nunca lançar exceção**, e revogar `EXECUTE` de todos os papéis de API (`revoke all on function public._org_effective_plan(uuid) from public, anon, authenticated, service_role;`).
  2. Definir `public.org_plan(p_org_id uuid)` apenas como: guarda `service_role`/membro (com `RAISE 42501`) + `return public._org_effective_plan(p_org_id);`.
  3. Definir `public.org_has_access(p_org_id uuid)` (`STABLE SECURITY DEFINER`, `set search_path = ''`, grant apenas a `authenticated, service_role`) como:
     ```sql
     return public.is_org_member(p_org_id)
        and public._org_effective_plan(p_org_id) <> 'expired';
     ```
     `org_has_access` **nunca** lança exceção (retorna `false` para não-membros) e é a única função de acesso usada nas policies RLS.
  4. Substituir o template `for all` das tabelas de negócio por **4 policies separadas** + `revoke all on public.<tabela> from anon;`:
     - `SELECT`: `using (public.is_org_member(org_id))` (org expirada mantém leitura);
     - `INSERT`: `with check (public.org_has_access(org_id))`;
     - `UPDATE`: `using (public.org_has_access(org_id)) with check (public.org_has_access(org_id))`;
     - `DELETE`: `using (public.org_has_access(org_id))`.
  5. Adicionar em `src/libs/server/context.ts`: `requireActivePlan(ctx)` na **Fase 1** (`HttpError(402, "Active plan required")` quando `ctx.plan === 'expired'`) e `requireEntitlement(ctx, featureKey)` na **Fase 3** (após criação de `plan_entitlements` em `BIL-CAT-01`).
- **Verificação:** `AUD-TST-01` (leitura vs escrita em org expirada; não-membro em `org_has_access` e em `UPDATE`/`DELETE` de tabela de negócio sem erro `42501`).

### `SEC-DB-03` (Média) — Janela canônica de acesso, `past_due_since`, `billing_settings` e ordenação por `tier_rank`

- **Achado no baseline:** `20261217000000_orgs_memberships_subscriptions.sql:138-142` aceita `status in ('active', 'trialing', 'past_due')` sem prazo limite e ordena por `created_at desc` (assim como `src/services/billing.ts:29`). Não há coluna `past_due_since`, de modo que usar `coalesce(current_period_end, updated_at)` renovaria a carência a cada upsert. Também não há checagem de `current_period_end` quando `cancel_at_period_end = true` — no Asaas, após `DELETE`, nenhum webhook adicional é enviado ao fim do período pago, mantendo a linha marcada como `active` após o vencimento.
- **Requisito:**
  1. **Representação única canônica** para assinatura cancelada com acesso restante até o fim do período pago (em Stripe e Asaas): `status = 'active'` + `cancel_at_period_end = true` + `current_period_end` preenchido. Não utilizar `status = 'canceled'` com acesso vigente.
  2. Criar tabela singleton `public.billing_settings` como fonte única de configuração (compartilhada entre `_org_effective_plan` e o job `BIL-REC-01`):
     ```sql
     create table public.billing_settings (
       id                  boolean primary key default true check (id),
       past_due_grace_days integer not null default 7 check (past_due_grace_days between 0 and 60),
       incomplete_ttl_days integer not null default 7 check (incomplete_ttl_days between 1 and 30),
       updated_at          timestamptz not null default now()
     );
     insert into public.billing_settings (id) values (true) on conflict do nothing;
     alter table public.billing_settings enable row level security;
     revoke all on public.billing_settings from public, anon, authenticated;
     ```
  3. Adicionar coluna `subscriptions.past_due_since timestamptz`: preenchida **somente na transição** para `'past_due'` (`coalesce(existing.past_due_since, now())`) e limpa (`null`) ao sair de `'past_due'`.
  4. Unificar a ordenação da assinatura efetiva em `public._org_effective_plan` e em `BillingRepository`: ordenar pelo **maior `tier_rank`** (na Fase 1, `case s.plan when 'pro' then 30 when 'creator' then 20 when 'starter' then 10 else 0 end desc`; a partir da Fase 3, `join public.plans p on p.id = s.plan order by p.tier_rank desc, s.updated_at desc`) e, em empate, `s.updated_at desc`.
  5. Implementação normativa SQL (`public._org_effective_plan`, `public.org_plan`, `public.org_has_access`):

```sql
create or replace function public._org_effective_plan(p_org_id uuid)
returns text
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_plan       text;
  v_trial_ends timestamptz;
  v_grace_days integer;
begin
  select bs.past_due_grace_days into v_grace_days
  from public.billing_settings bs
  where bs.id = true;
  v_grace_days := coalesce(v_grace_days, 7);

  select s.plan into v_plan
  from public.subscriptions s
  left join public.plans p on p.id = s.plan
  where s.org_id = p_org_id
    and (
      (s.status in ('active', 'trialing')
        and not (s.cancel_at_period_end
                 and s.current_period_end is not null
                 and s.current_period_end <= now()))
      or (s.status = 'past_due'
        and s.past_due_since is not null
        and s.past_due_since + pg_catalog.make_interval(days => v_grace_days) > now())
    )
  order by coalesce(p.tier_rank, 0) desc, s.updated_at desc
  limit 1;

  if v_plan is not null then
    return v_plan;
  end if;

  select o.trial_ends_at into v_trial_ends
  from public.organizations o
  where o.id = p_org_id;

  if v_trial_ends is not null and v_trial_ends > now() then
    return 'trial';
  end if;

  return 'expired';
end;
$$;

create or replace function public.org_plan(p_org_id uuid)
returns text
language plpgsql stable security definer
set search_path = ''
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and not public.is_org_member(p_org_id) then
    raise exception 'not a member of this organization' using errcode = '42501';
  end if;

  return public._org_effective_plan(p_org_id);
end;
$$;

create or replace function public.org_has_access(p_org_id uuid)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select public.is_org_member(p_org_id)
     and public._org_effective_plan(p_org_id) <> 'expired';
$$;

revoke all on function public._org_effective_plan(uuid) from public, anon, authenticated, service_role;
revoke all on function public.org_plan(uuid) from public, anon, authenticated;
revoke all on function public.org_has_access(uuid) from public, anon, authenticated;
grant execute on function public.org_plan(uuid) to authenticated, service_role;
grant execute on function public.org_has_access(uuid) to authenticated, service_role;
```
*(Na Fase 1, antes da criação de `public.plans` em `BIL-CAT-01`, usar `case s.plan when 'pro' then 30 when 'creator' then 20 when 'starter' then 10 else 0 end` no `ORDER BY`.)*

- **Verificação:** `AUD-TST-01`, `AUD-TST-02`.

### `SEC-DB-04` (Baixa) — Sanitização de nome em `handle_new_user()` e `create_organization()`

- **Achado no baseline:** `20261217000000_orgs_memberships_subscriptions.sql:21` define `check (char_length(name) between 1 and 120)`. Em `handle_new_user()` (`linhas 225–227`), nomes > 120 caracteres ou compostos só por espaços abortam o signup; em `create_organization(p_name)` (`linhas 257–259`), não há `btrim` nem validação prévia de comprimento.
- **Requisito:**
  1. Alterar a constraint de `organizations.name` para `check (char_length(btrim(name)) between 1 and 120)`.
  2. Em `handle_new_user()`, calcular:
     `v_name := coalesce(nullif(pg_catalog.btrim(pg_catalog.left(pg_catalog.btrim(coalesce(new.raw_user_meta_data->>'name', '')), 120)), ''), nullif(pg_catalog.btrim(pg_catalog.left(pg_catalog.btrim(pg_catalog.split_part(coalesce(new.email, ''), '@', 1)), 120)), ''), 'Personal');`
  3. Em `create_organization(p_name text)`, aplicar `v_name := pg_catalog.btrim(coalesce(p_name, ''));`, validar `char_length(v_name) between 1 and 120` lançando `errcode = '22023'` caso inválido, e inserir `v_name`.
- **Verificação:** `AUD-TST-01`, `AUD-TST-03`.

### `SEC-DB-05` (Baixa) — Isolamento estrito do client privilegiado (`SUPABASE_SECRET_KEY`)

- **Achado no baseline:** `src/libs/supabase/server.ts:10` exporta `supabaseServerClient` (secret key) no mesmo módulo que `createClient()` (cookies), sem `import "server-only"`. Os 5 pontos de importação atuais são: `src/app/(backend)/api/v1/payments/checkout/route.ts:7`, `src/app/(backend)/api/v1/payments/portal/route.ts:7`, `src/app/(backend)/api/v1/orgs/trial/route.ts:7`, `src/libs/server/rateLimit.ts:4` e `src/libs/server/billing/webhook.ts:4`.
- **Requisito:**
  1. Criar `src/libs/supabase/admin.ts` com `import "server-only"` e `{ auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } }`, removendo `supabaseServerClient` de `src/libs/supabase/server.ts`.
  2. Migrar todos os 5 pontos de importação (e novos handlers/serviços privilegiados) para `@/libs/supabase/admin`.
  3. Configurar `no-restricted-imports` em `eslint.config.mjs` proibindo `src/app/(frontend)/**`, `src/components/**`, `src/hooks/**` e `src/bridges/**` de importar `@/libs/supabase/admin`.
- **Verificação:** `AUD-TST-03` (`pnpm lint`).

### `SEC-DB-06` (Alta — Novo na v2.1) — Hardening de colunas, hierarquia de papéis e proteção do último `owner` em `memberships`

- **Achado no baseline:** `20261217000000_orgs_memberships_subscriptions.sql:293-294` revoga colunas apenas em `organizations`; `memberships` (`linhas 297–320`) mantém `UPDATE` em **todas as colunas** para `authenticated`. Um `admin` pode executar `UPDATE public.memberships SET user_id = '<uuid_terceiro>'` e adicionar terceiros sem consentimento (burlando `DOM-ORG-02`), além de poder rebaixar outro `admin` ou alterar a própria linha. Também não há proteção contra remoção/rebaixamento do último `owner`.
- **Requisito (entregue na Fase 1):**
  1. Executar `revoke all on ... from anon;` em todas as tabelas do schema `public` que não possuem policy para `anon`.
  2. Em `public.memberships`, restringir explicitamente os privilégios de coluna:
     ```sql
     revoke all on public.memberships from public, anon, authenticated;
     grant select on public.memberships to authenticated;
     grant update (role) on public.memberships to authenticated;
     grant delete on public.memberships to authenticated;
     ```
  3. Substituir as policies de `UPDATE` e `DELETE` em `public.memberships`:
     - `UPDATE (role)`: exige `user_id <> auth.uid()`, `role <> 'owner'` no `USING` e no `WITH CHECK`, e hierarquia estrita: `public.has_org_role(org_id, array['owner']::public.org_role[])` (owner gerencia `admin` e `member`), ou (`public.has_org_role(org_id, array['admin']::public.org_role[]) and role = 'member'`) aplicado tanto à linha antiga (`USING`) quanto à nova (`WITH CHECK`) para que um `admin` nunca promova para `admin` nem altere outro `admin`.
     - `DELETE`: auto-saída permitida se `user_id = auth.uid() and role <> 'owner'`; `owner` remove qualquer não-`owner`; `admin` remove apenas `role = 'member'`.
  4. Criar trigger `before update of role or delete on public.memberships` (`public.enforce_org_has_owner()`, `set search_path = ''`): quando `old.role = 'owner'` e (`tg_op = 'DELETE'` ou `new.role <> 'owner'`), verificar se a org `old.org_id` ainda existe (`select 1 from public.organizations where id = old.org_id for update` — se a org estiver sendo deletada por cascade, permitir) e, se não houver outro `owner` na org, abortar com `errcode = '23514'`.
- **Verificação:** `AUD-TST-01`.

---

## 2. Segurança de Auth, Recovery e Borda HTTP (`SEC-AUTH-*`, `SEC-HTTP-*`)

### `SEC-AUTH-01` (Alta) — Recovery cross-device via `token_hash`, correção do `signup` e consolidação OAuth

- **Achado no baseline:**
  1. `src/app/(frontend)/(auth)/signup/page.tsx` possui 283 linhas; nas **linhas 97–108**, o bloco `if (!isValidEmailResponse || !isPasswordValid || !isPasswordsMatch)` despacha `SET_ERRORS` **sem `return`**, permitindo envio para `SignUpBridge` se `isTermsAccepted` for verdadeiro (o `finally` nas linhas `144–146` já limpa `SET_LOADING: false`).
  2. `src/services/auth.ts:45-51` (`forgotPassword`) usa `resetPasswordForEmail` via `@supabase/ssr` (`src/app/(backend)/api/v1/auth/forgot-password/route.ts:14`), gravando `code_verifier` PKCE em cookie do navegador solicitante — links abertos em outro dispositivo falham. Além disso, `src/app/(frontend)/(auth)/new-password/page.tsx:75-85` lê `?code=` sem trocá-lo por sessão (`src/libs/supabase/client.ts:11` tem `detectSessionInUrl: false`), fazendo `POST /api/v1/auth/new-password` retornar `401`. Em contraste, `src/app/(backend)/api/v1/auth/confirm-signup/route.ts:15` (`src/services/auth.ts:39-43`) já usa `verifyOtp({ token_hash, type })`.
  3. Divergência de política de senha: `>= 6` em `signin/page.tsx:70`, `signup/page.tsx:93`, `new-password/page.tsx:95` vs `< 8` em `signup/route.ts:17` e `new-password/route.ts:12`.
  4. Duas rotas OAuth idênticas existem: `src/app/(backend)/api/v1/auth/oauth/route.ts` e `src/app/(backend)/api/v1/auth/oauth/signin/route.ts` (`src/bridges/oauth.ts:3` chama `/api/v1/auth/oauth/signin`); `new-password/route.ts:4` importa `clientIp` sem uso.
- **Requisito:**
  1. Inserir `return;` imediatamente após o `dispatch` em `signup/page.tsx:108`.
  2. Definir `MIN_PASSWORD_LENGTH = 8` e `MAX_PASSWORD_LENGTH = 256` em `src/constants/auth.ts` e aplicar em todas as UIs e rotas.
  3. Adotar **`token_hash` + `verifyOtp({ token_hash, type: "recovery" })`** como fluxo primário de recuperação (exigindo alteração do template "Reset Password" no painel Supabase para `{{ .SiteURL }}/new-password?token_hash={{ .TokenHash }}&type=recovery`), mantendo `exchangeCodeForSession(code)` apenas como fallback quando `?code=` estiver presente sem `token_hash`.
  4. Criar `POST /api/v1/auth/recovery/exchange` com rate limit **fail-closed** (`limits.recoveryIp`): aceita `{ tokenHash, type }` ou `{ code }`, **rejeita com `400` qualquer `type !== "recovery"`**, cria os cookies `httpOnly` de sessão e retorna `{ response: { ok: true } }`. Em `new-password/page.tsx`, executar a troca no mount e remover os parâmetros da URL (`window.history.replaceState`).
  5. Excluir `src/app/(backend)/api/v1/auth/oauth/route.ts` e remover o import não utilizado `clientIp` em `new-password/route.ts`.
- **Verificação:** `AUD-TST-03`.

### `SEC-AUTH-02` (Média) — Proteção contra tomada de conta na troca de senha

- **Achado no baseline:** `src/app/(backend)/api/v1/auth/new-password/route.ts:14-21` permite alterar a senha com qualquer sessão autenticada, sem comprovação recente de credencial nem revogação de sessões paralelas.
- **Requisito:** Exigir sessão de recuperação recente (`amr` definido em `SEC-AUTH-04`) ou reautenticação explícita antes de chamar `updatePassword`, e executar `supabase.auth.signOut({ scope: "others" })` imediatamente após a alteração.
- **Verificação:** `AUD-TST-03`.

### `SEC-AUTH-03` (Alta) — Controles nativos no Supabase Auth (Publishable Key exposta)

- **Achado no baseline:** `src/libs/supabase/client.ts:4-5` expõe `NEXT_PUBLIC_SUPABASE_URL` e `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` ao navegador, permitindo chamadas diretas a `/auth/v1/*` fora das rotas Next.js.
- **Requisito:** Habilitar no Supabase Auth (refletido em `supabase/config.toml` + checklist de deploy): CAPTCHA (Turnstile/hCaptcha), `minimum_password_length = 8`, rate limits nativos do GoTrue e allowlist estrita de `additional_redirect_urls`.
- **Verificação:** `AUD-TST-03` (presença e validação de `supabase/config.toml` no CI).

### `SEC-AUTH-04` (Média — Novo na v2.1) — Reautenticação via `amr` / Nonce Nativo e Consentimento LGPD (`user_consents`)

- **Achado no baseline:** `src/services/auth.ts:53-57` chama `updateUser({ password })` sem verificar `amr` nem `nonce`. Além disso, `signup/page.tsx:110-116` valida o aceite dos Termos apenas em estado local do navegador; `src/bridges/signup.ts` e `api/v1/auth/signup/route.ts` não registram aceite em banco, e usuários que entram via OAuth ou `/auth/v1/signup` direto acessam o dashboard sem registro auditável de consentimento (LGPD).
- **Requisito:**
  1. **Definição formal de sessão de recuperação recente:** Extrair a claim `amr` do JWT validado (via `supabase.auth.getClaims()` após `getUser()`, disponível em `@supabase/supabase-js@2.106.2`) e exigir ao menos um item com `method in ("recovery", "otp")` cujo `timestamp` tenha ocorrido há menos de `600` segundos (`nowEpoch - timestamp <= 600`).
  2. **Fluxo fora de recuperação (Configurações):** Adotar preferencialmente o fluxo nativo **"Secure password change"** do Supabase (`supabase.auth.reauthenticate()` enviando OTP/nonce ao e-mail verificado + `supabase.auth.updateUser({ password, nonce })`), evitando validar `currentPassword` via `signInWithPassword` (que emite sessão extra e consome o rate limit de login). Manter `currentPassword` documentado apenas como alternativa caso o projeto desabilite *Secure password change*.
  3. **Consentimento LGPD server-side (`public.user_consents`):**
     ```sql
     create table public.user_consents (
       user_id       uuid not null references auth.users(id) on delete cascade,
       terms_version text not null,
       accepted_at   timestamptz not null default now(),
       ip_hash       text,
       user_agent    text,
       primary key (user_id, terms_version)
     );
     alter table public.user_consents enable row level security;
     revoke all on public.user_consents from public, anon, authenticated;
     grant select on public.user_consents to authenticated;
     create policy "users read own consents"
       on public.user_consents for select to authenticated
       using (user_id = auth.uid());
     ```
     Gravar via rota `POST /api/v1/me/consent` (usando client `admin` para registrar `ip_hash` e `user_agent` com `CURRENT_TERMS_VERSION`, além de gravar no `signup` quando `termsAccepted === true`).
  4. **Gate no `/dashboard`:** `getRequestContext()` consulta a existência do registro `(user.id, CURRENT_TERMS_VERSION)` e o layout do `/dashboard` bloqueia/redireciona para tela de aceite de termos qualquer usuário (OAuth, signup direto ou versão atualizada) que ainda não tenha consentimento persistido.
- **Verificação:** `AUD-TST-01`, `AUD-TST-03`.

### `SEC-HTTP-01` (Média) — `clientIp()` consciente de proxy e Rate Limit anti-lockout

- **Achado no baseline:** `src/libs/server/rateLimit.ts:12-19` retorna `h.get("x-forwarded-for")?.split(",")[0]?.trim()`. Embora a Vercel reescreva o primeiro hop de `x-forwarded-for`, proxies como Nginx/ALB apenas acrescentam IPs à direita, permitindo spoofing; e na Cloudflare `cf-connecting-ip` só é confiável se a origem aceitar conexões exclusivamente dos IPs da Cloudflare. Além disso, `limits.signinEmail` (`linha 49`, 10/10min por e-mail) permite lockout de terceiros.
- **Requisito:**
  1. Configurar `TRUSTED_PROXY_STRATEGY` (`"vercel"` | `"cloudflare"` | `"none"` | `^hops:[1-9]$`):
     - `vercel`: prioriza `x-vercel-forwarded-for` / primeiro hop de `x-forwarded-for` (com documentação da garantia de reescrita da Vercel);
     - `cloudflare`: lê `cf-connecting-ip` (com documentação da exigência de firewall restrito à Cloudflare / Authenticated Origin Pulls);
     - `hops:<N>`: extrai `parts[parts.length - N]` de `x-forwarded-for`;
     - `none`: retorna `"unknown"` sem confiar em headers encaminhados.
  2. Substituir `signinEmail` por `signinIp(ip)` (20/10min) + `signinIpEmail(ip, email)` (10/10min) + `signinEmailGlobal(email)` (50/15min), e adicionar `recoveryIp(ip)` (10/10min) e `createOrgUser(userId)` (5/hora).
- **Verificação:** `AUD-TST-03`.

### `SEC-HTTP-02` (Baixa/Média) — Proteção CSRF, `Content-Type` estrito e Headers base

- **Achado no baseline:** `src/proxy.ts:11-21` não valida origem em requisições mutáveis; `src/libs/server/http.ts:21-29` aceita qualquer `Content-Type` parseável como JSON; `next.config.ts:1-12` não define headers de segurança.
- **Requisito:** Validar `Origin`/`Referer` no `src/proxy.ts` conforme `SEC-HTTP-03`, exigir `Content-Type: application/json` em `readJson()` (`415 Unsupported Media Type`), e configurar em `next.config.ts`: `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy: camera=(), microphone=(), geolocation=()`, `X-Frame-Options: DENY` e `Strict-Transport-Security` (em produção).
- **Verificação:** `AUD-TST-03`.

### `SEC-HTTP-03` (Média — Novo na v2.1) — Isenções exatas de CSRF, rota `/webhooks/stripe`, CSP Report-Only com Datadog e Fail-Closed seletivo

- **Achado no baseline:**
  1. O webhook Stripe está no caminho base `src/app/(backend)/api/v1/payments/webhooks/route.ts` (`/api/v1/payments/webhooks`, usado por `package.json:15`).
  2. `src/libs/datadog.ts:14` inicializa `@datadog/browser-rum` com `site: 'us5.datadoghq.com'` em `src/app/(frontend)/layout.tsx:36`, e o Next.js injeta scripts inline de hidratação.
  3. `src/libs/server/rateLimit.ts:25-41` faz *fail-open* em todas as rotas.
- **Requisito:**
  1. **Isenções exatas de CSRF (`proxy.ts`):** Para `POST | PUT | PATCH | DELETE` em `/api/**`, isentar **apenas** `/api/v1/payments/webhooks` (exato), `/api/v1/payments/webhooks/**` e `/api/v1/cron/**`. Qualquer outra escrita sob `/api/**` **sem `Origin` e sem `Referer`**, ou cuja origem difira de `NEXT_PUBLIC_PROJECT_URL`, DEVE retornar `403 Forbidden`.
  2. **Migração da rota de webhook Stripe:** Criar `src/app/(backend)/api/v1/payments/webhooks/stripe/route.ts`, manter `src/app/(backend)/api/v1/payments/webhooks/route.ts` como alias depreciado por uma versão e atualizar `package.json` (`stripe:listen`) para `localhost:3000/api/v1/payments/webhooks/stripe`.
  3. **CSP configurável (`CSP_MODE`, Decisão Homologada `3A`):** Headers contra clickjacking e sniffing (`X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy`, `HSTS` em produção e `frame-ancestors 'none'`) entram **em vigor desde o dia 1**. Já a diretiva completa (`script-src 'self' 'nonce-<nonce>' 'strict-dynamic'`, `worker-src 'self' blob:` para Session Replay do Datadog, `connect-src 'self' <NEXT_PUBLIC_SUPABASE_URL> https://*.browser-intake-us5-datadoghq.com https://*.browser-intake-datadoghq.com`, `object-src 'none'`, `base-uri 'self'`) é emitida via `Content-Security-Policy-Report-Only` quando `CSP_MODE=report-only` (default) e via `Content-Security-Policy` quando `CSP_MODE=enforce`.
  4. **Modo `fail-closed` seletivo no `enforceRateLimit`:** Aceitar opção `{ mode: "fail-open" | "fail-closed" }`: manter `fail-open` em `signin`, `signup`, `forgot-password`, `confirm-signup` e `oauth`; exigir **`fail-closed` (`503 Service Unavailable`)** em `payments/checkout`, `payments/portal`, `orgs/trial`, `auth/recovery/exchange` e criação de organização.
- **Verificação:** `AUD-TST-03`.

---

## 3. Domínio Multi-Tenant e Identificação Fiscal (`DOM-ORG-*`)

### `DOM-ORG-01` (Alta) — CNPJ Alfanumérico (IN RFB 2.229/2024), Griefing no Trial e Isolamento LGPD (`org_billing_profiles`)

- **Achado no baseline:**
  1. `src/utils/cnpj.ts:3-4` remove não-dígitos com `.replace(/\D/g, "")` e `20261217000000_orgs_memberships_subscriptions.sql:23,88` restringe `cnpj ~ '^[0-9]{14}$'`; `src/components/v1/TrialActivation.tsx:59` define `inputMode="numeric"`.
  2. `src/libs/server/cnpjLookup.ts:12-25` valida apenas existência e situação `"ATIVA"` na BrasilAPI, sem comprovar titularidade — qualquer pessoa pode queimar o trial de um CNPJ público alheio (`trial_claims` permanente).
  3. A policy `SELECT` de `organizations` (`20261217000000_orgs_memberships_subscriptions.sql:284-286`) expõe todas as colunas a qualquer `member`, impedindo armazenar CPF (`tax_id`) diretamente em `organizations` sem expor dado pessoal (LGPD).
- **Requisito:**
  1. **CNPJ Alfanumérico (Fase 1):** Atualizar `normalizeCnpj` (`src/utils/cnpj.ts`) para remover apenas `[.\-/\s]`, converter com `.toUpperCase()`, validar `^[0-9A-Z]{12}[0-9]{2}$`, rejeitar caracteres todos iguais e calcular os dois dígitos verificadores módulo 11 usando `(charCodeAt(i) - 48)`. Atualizar `organizations.cnpj` e `trial_claims.cnpj` para `check (cnpj ~ '^[0-9A-Z]{12}[0-9]{2}$')` e alterar `TrialActivation.tsx:59` para `inputMode="text"`.
  2. **Risco de Griefing & Desacoplamento de `tax_id`:** `claim_trial()` **não** preenche `tax_id` automaticamente (CNPJ do trial não prova titularidade e nunca vira documento fiscal de faturamento sem confirmação explícita). Documentar o risco de griefing e criar `public.trial_claim_releases (id uuid pk, cnpj text not null, released_org_id uuid, reason text not null, released_at timestamptz not null default now())` + RPC `public.release_trial_claim(p_cnpj text, p_reason text)` (`SECURITY DEFINER`, `service_role` only) para suporte auditado.
  3. **Fallback de `lookupCnpj`:** Introduzir interface de provider de consulta com suporte a `CNPJ_FALLBACK_URL`. Se `cnpj` contiver letras (`/[A-Z]/`) e o provider primário (BrasilAPI) retornar `400` ou `404`, consultar o fallback antes de retornar `null`; se ambos falharem por rede/5xx, retornar `503`.
     > [!WARNING] Verificar na documentação oficial
     > Confirmar em teste de integração contra o ambiente real da BrasilAPI (`/api/cnpj/v1/{cnpj}`) o comportamento exato diante dos primeiros CNPJs alfanuméricos emitidos após julho/2026 antes de assumir cobertura de 100% sem fallback.
  4. **Isolamento LGPD em `public.org_billing_profiles` (Fase 4):**
     ```sql
     create table public.org_billing_profiles (
       org_id      uuid primary key references public.organizations(id) on delete cascade,
       tax_id      text not null,
       tax_id_type text not null check (tax_id_type in ('cpf', 'cnpj')),
       updated_by  uuid references auth.users(id) on delete set null,
       updated_at  timestamptz not null default now(),
       check (
         (tax_id_type = 'cpf'  and tax_id ~ '^[0-9]{11}$') or
         (tax_id_type = 'cnpj' and tax_id ~ '^[0-9A-Z]{12}[0-9]{2}$')
       )
     );
     alter table public.org_billing_profiles enable row level security;
     revoke all on public.org_billing_profiles from public, anon, authenticated;
     grant select on public.org_billing_profiles to authenticated;
     create policy "org admins read billing profile"
       on public.org_billing_profiles for select to authenticated
       using (public.has_org_role(org_id, array['owner','admin']::public.org_role[]));
     ```
     Criar `src/utils/taxId.ts` (`normalizeTaxId` validando DV de CPF + rejeição de sequências repetidas, além de CNPJ alfanumérico) e rota `PUT /api/v1/orgs/billing-profile` (`owner | admin`), que grava via client `admin` e, se existir `billing_customers` para `asaas`, executa `PUT /v3/customers/{id}` com o novo `cpfCnpj`.
- **Verificação:** `AUD-TST-01`, `AUD-TST-02`, `AUD-TST-03`.

### `DOM-ORG-02` (Média) — Rota/UI de Criação de Org, Remoção do INSERT Direto e Convites com Consentimento

- **Achado no baseline:** `public.create_organization(p_name text)` **já existe** em `20261217000000_orgs_memberships_subscriptions.sql:245-269` com `grant execute ... to authenticated`, mas não possui rota/UI, validação `btrim` (`SEC-DB-04`), revogação explícita de `anon` (`SEC-DB-01`) nem rate limit; também não há rota para trocar `active_org` (`src/services/organization.ts:16,52-61` já lê o cookie), e a policy `"admins can add members"` (`linhas 301–306`) permite `INSERT` arbitrário de `user_id` sem consentimento.
- **Requisito:**
  1. **`DOM-ORG-02.1` (Fase 1):** Remover imediatamente a policy `"admins can add members"` em `public.memberships`. A adição de novos membros fica temporariamente indisponível até a conclusão da Fase 5.
  2. **Criação e Troca de Org (Fase 5):** Adicionar guarda interna de cota/rate limit dentro de `create_organization(p_name)` (contra abuso direto via PostgREST), criar rota `POST /api/v1/orgs` (rate limit `limits.createOrgUser` **fail-closed**) e `POST /api/v1/orgs/switch` (valida membership via RLS e grava cookie `active_org` `httpOnly`, `sameSite: "lax"`, `secure` em prod).
  3. **Convites e Transferência de Ownership (Fase 5):** Criar `public.org_invitations` (`token_hash` SHA-256 único, `role in ('admin', 'member')`, convite de `'admin'` restrito a `owner`), RPC `accept_org_invitation(p_token text)` (`SECURITY DEFINER`, exige e-mail verificado correspondente) e RPC `transfer_org_ownership(p_org_id uuid, p_new_owner_id uuid)` (`SECURITY DEFINER`, troca atômica rebaixando o owner anterior para `admin`).
- **Verificação:** `AUD-TST-01`, `AUD-TST-03`.

---

## 4. Arquitetura de Billing Desacoplada (`BIL-*`)

```mermaid
flowchart LR
  UI["Rotas API e UI"] --> BS["BillingService (Dominio)"]
  BS --> CAT["Catalogo DB (plans, plan_prices, plan_entitlements)"]
  BS --> ATT["checkout_attempts (Lock Unico)"]
  BS --> GW["PaymentGateway (Port)"]
  GW --> ST["StripeGateway"]
  GW --> AS["AsaasGateway"]
  WH["Webhook /webhooks/:provider"] --> GW
  WH --> RPC["apply_subscription_snapshot (RPC)"]
  RPC --> OUT["domain_outbox"]
  CRON["Cron Worker (Retry / Outbox / Reconcile)"] --> GW
  CRON --> RPC
  CRON --> OUT
```

### `BIL-CAT-01` (Alta) — Catálogo Versionável no Postgres e Script `catalog:verify`

- **Achado no baseline:** `src/libs/server/billing/stripe.ts:13-21,41-55` resolve planos pelo nome/metadata no Stripe e trunca valores com `.toFixed(0)`; `src/app/(backend)/api/v1/payments/plans/route.ts:17` chama `stripe.prices.list` sem cache; `20261217000000_orgs_memberships_subscriptions.sql:64-65` exige `external_price_id text not null` e `check (plan in ('starter','creator','pro'))`; `src/utils/calculateCurrencyAmount.ts:1-14` aplica multiplicador hardcoded `brl: 6`; `src/components/v1/Dashboard/Menu.tsx:32-34` mistura acesso de `starter` e `creator`.
- **Requisito:**
  1. Modelar catálogo versionável no Postgres:
     ```sql
     create table public.plans (
       id         text primary key,
       name       text not null,
       tier_rank  integer not null unique,
       active     boolean not null default true,
       sort_order integer not null default 0
     );

     create table public.plan_prices (
       id                uuid primary key default gen_random_uuid(),
       plan_id           text not null references public.plans(id) on delete restrict,
       provider          public.billing_provider not null,
       interval          text not null check (interval in ('month', 'year')),
       currency          char(3) not null check (currency ~ '^[a-z]{3}$'),
       amount_minor      bigint not null check (amount_minor > 0),
       external_price_id text,
       active            boolean not null default true,
       unique (provider, external_price_id)
     );

     create unique index plan_prices_active_unique_idx
       on public.plan_prices (plan_id, provider, interval, currency)
       where active = true;

     create table public.plan_entitlements (
       plan_id     text not null references public.plans(id) on delete cascade,
       feature_key text not null,
       limit_value integer,
       primary key (plan_id, feature_key)
     );
     ```
  2. Em `public.subscriptions`: trocar `check (plan in (...))` por FK `references public.plans(id)`, tornar `external_price_id` **nullable** e adicionar `plan_price_id uuid references public.plan_prices(id)`.
  3. **RLS do catálogo:** Habilitar RLS nas 3 tabelas; `revoke all from public, anon, authenticated; grant select to anon, authenticated;`; criar policies `SELECT` para `anon, authenticated` (`plans` com `using (active = true)`, `plan_prices` com `using (active = true)`, `plan_entitlements` com `using (true)`).
  4. Checkout recebe apenas `{ planPriceId, paymentMethod? }` (`planPriceId` UUID interno ativo do `BILLING_PROVIDER`). Remover `calculateCurrencyAmount.ts` e formatar com `Intl.NumberFormat(locale, { style: "currency", currency })` sobre `amount_minor / 100`. Em `Dashboard/Menu.tsx`, comparar `tier_rank`.
  5. Adicionar `pnpm catalog:verify` (executado no CI com chave de teste Stripe), validando cada linha ativa de `plan_prices` (`provider = 'stripe'`) contra `stripe.prices.retrieve(external_price_id)` (`unit_amount`, `currency`, `recurring.interval`, `active === true`) e falhando o build em divergências.
- **Verificação:** `AUD-TST-01`, `AUD-TST-03`.

### `BIL-GW-01` (Alta) — Porta `PaymentGateway`, `NormalizedEvent` e Política de Troca de Plano

- **Achado no baseline:** `src/libs/server/billing/types.ts:41-77` acopla `parseWebhook(request: Request)` ao runtime HTTP, força `externalPriceId: string` não-nulo, retorna `null` em `createPortal` (501 em `portal/route.ts:27`) e omite `capabilities`, `cancelSubscription` e `changePlan`.
- **Requisito:**
  1. Definir os contratos completos em `src/libs/server/billing/types.ts`:

```ts
export type BillingProviderId = "stripe" | "asaas";
export type PaymentMethod = "card" | "pix" | "boleto";
export type SubscriptionStatus =
  | "trialing"
  | "active"
  | "past_due"
  | "canceled"
  | "incomplete"
  | "paused";

export type GatewayCapabilities = {
  hostedCheckout: boolean;
  hostedPortal: boolean;
  inAppCancel: boolean;
  inAppPlanChange: boolean;
  invoiceLink: boolean;
  requiresTaxId: boolean;
  supportedMethods: readonly PaymentMethod[];
};

export type CatalogPrice = {
  id: string;
  planId: string;
  planName: string;
  provider: BillingProviderId;
  interval: "month" | "year";
  currency: string;
  amountMinor: number;
  externalPriceId: string | null;
};

export type NormalizedEvent = {
  externalEventId: string;
  type: string;
  subscriptionId: string | null;
  customerId: string | null;
  externalReference: string | null;
  isActivation: boolean;
  rawPayload: Record<string, unknown>;
};

export type NormalizedSubscription = {
  externalId: string;
  externalCustomerId: string;
  externalPriceId: string | null;
  planId: string | null;
  planPriceId: string | null;
  status: SubscriptionStatus;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  pendingInvoiceUrl: string | null;
};

export type StartSubscriptionResult =
  | { kind: "redirect"; url: string; externalRef: string }
  | { kind: "pending_invoice"; externalSubscriptionId: string; invoiceUrl: string };

export interface PaymentGateway {
  readonly id: BillingProviderId;
  readonly capabilities: GatewayCapabilities;

  ensureCustomer(input: { orgId: string; name: string; email?: string; taxId?: string | null }): Promise<string>;
  startSubscription(input: {
    orgId: string;
    customerId: string;
    price: CatalogPrice;
    paymentMethod?: PaymentMethod;
    successUrl: string;
    cancelUrl: string;
  }): Promise<StartSubscriptionResult>;
  cancelSubscription(externalId: string, opts: { atPeriodEnd: boolean }): Promise<void>;
  changePlan(externalId: string, newPrice: CatalogPrice, orgId: string): Promise<void>;
  createPortal?(input: { customerId: string; returnUrl: string }): Promise<{ url: string }>;

  verifyWebhook(rawBody: string, headers: Headers): Promise<NormalizedEvent>;
  fetchSubscription(externalId: string): Promise<NormalizedSubscription | null>;
}
```

  2. Em `AsaasGateway.changePlan(externalId, newPrice, orgId)`: enviar `PUT /v3/subscriptions/{id}` com `value`, `cycle`, `description`, `updatePendingPayments` **e `externalReference: "${orgId}:${newPrice.id}"`**, atualizando `subscriptions.plan_price_id` e `subscriptions.plan`. Na resolução de plano durante webhooks/reconciliação, priorizar `plan_prices.external_price_id` (quando não nulo), depois `subscriptions.plan_price_id` local e por último o `planPriceId` de `externalReference` validado em `plan_prices`.
  3. **Política normativa de Upgrade/Downgrade no Asaas (Decisão Homologada `1A`):**
     - **Downgrade:** sempre agendado para o próximo ciclo (`updatePendingPayments: true` somente se a fatura `PENDING` tiver `dueDate > hoje` em `America/Sao_Paulo`, preservando o plano atual até `current_period_end`).
     - **Upgrade:** aplicação imediata via cobrança avulsa pró-rata (`POST /v3/payments`) para `(newAmountMinor - currentAmountMinor) * remainingSeconds / periodSeconds`, com `externalReference: "upgrade:${orgId}:${externalSubscriptionId}:${newPrice.id}"`. O plano local e o `PUT /v3/subscriptions/{id}` **só são aplicados após confirmação de pagamento no webhook** (`PAYMENT_CONFIRMED` / `PAYMENT_RECEIVED`), jamais de forma otimista. Se o valor pró-rata calculado for inferior ao mínimo operacional de `R$ 5,00` (`500` centavos) do Asaas, a micro-diferença é dispensada e o upgrade + `PUT /v3/subscriptions/{id}` são aplicados imediatamente.
- **Verificação:** `AUD-TST-02`.

### `BIL-GW-02` (Alta) — Concorrência via `checkout_attempts`, Expiração de Sessão Stripe e Segurança no `startSubscription` Asaas

- **Achado no baseline:** `src/app/(backend)/api/v1/payments/checkout/route.ts:27-30` checa apenas `["active", "trialing", "past_due"]` na última linha por `created_at desc` sem lock entre checagem e chamada ao gateway; `src/libs/server/billing/stripe.ts:84` usa `idempotencyKey` sem hash de parâmetros e `createCheckout` (`linhas 89–102`) não define `expires_at` nem expira sessões abertas anteriores.
- **Requisito:**
  1. Criar tabela `public.checkout_attempts` com índice único parcial (eliminando `pg_advisory_xact_lock`, que não sobrevive após o retorno da RPC):
     ```sql
     create table public.checkout_attempts (
       id            uuid primary key default gen_random_uuid(),
       org_id        uuid not null references public.organizations(id) on delete cascade,
       provider      public.billing_provider not null,
       plan_price_id uuid not null references public.plan_prices(id),
       status        text not null check (status in ('pending', 'completed', 'abandoned', 'failed')),
       external_ref  text,
       created_at    timestamptz not null default now(),
       expires_at    timestamptz not null default (now() + interval '2 minutes')
     );
     create unique index checkout_attempts_one_pending_per_org_idx
       on public.checkout_attempts (org_id)
       where status = 'pending';
     alter table public.checkout_attempts enable row level security;
     revoke all on public.checkout_attempts from public, anon, authenticated;
     ```
     RPCs `SECURITY DEFINER` (`service_role` only):
     - `begin_checkout_attempt(p_org_id, p_provider, p_plan_price_id)`: trava a org (`FOR UPDATE`), verifica se já há assinatura vigente usando **exatamente o mesmo predicado de `_org_effective_plan`** (lançando `ALREADY_SUBSCRIBED` -> `409`, inclusive para `active + cancel_at_period_end`), marca `pending` vencidas (`expires_at < now()`) como `'abandoned'`, captura o último `external_ref` `'completed'` anterior naquele provider, insere nova `'pending'` (ou falha com `CHECKOUT_IN_PROGRESS` -> `409`) e retorna `{ attempt_id, previous_external_ref }`.
     - `complete_checkout_attempt(p_attempt_id, p_external_ref)` e `fail_checkout_attempt(p_attempt_id)`.
  2. **Reassinatura após cancelamento com período vigente (`POST /api/v1/payments/resume`):** Stripe executa `subscriptions.update(id, { cancel_at_period_end: false })`; Asaas cria nova assinatura com `nextDueDate = data(current_period_end)` em `America/Sao_Paulo`, evitando cobrança dupla.
  3. **Stripe (`StripeGateway`):**
     - `ensureCustomer`: `idempotencyKey = org-cust-${orgId}-${sha256(name + email).slice(0, 8)}`.
     - `startSubscription`: se houver `previous_external_ref` (`cs_...`) ainda `open`, chamar `stripe.checkout.sessions.expire(previousExternalRef)` antes de criar a nova (se já `complete`, abortar com `409`). Definir `expires_at: Math.floor(Date.now() / 1000) + 1800` (30 min, mínimo oficial do Stripe) e gravar `session.id` em `external_ref`.
  4. **Asaas (`AsaasGateway`):**
     - `ensureCustomer`: exigir `taxId` de `org_billing_profiles` (`422 TAX_ID_REQUIRED`), consultar `GET /v3/customers?externalReference={orgId}` antes de `POST /v3/customers` e enviar `access_token` + `User-Agent`.
     - Antes de excluir assinatura `incomplete` anterior (`DELETE /v3/subscriptions/{oldId}`), **chamar `fetchSubscription(oldId)`**: se já houver pagamento `CONFIRMED`/`RECEIVED`, abortar o novo checkout com `409` e aplicar o snapshot ativo.
     - Enviar `value: Number((price.amountMinor / 100).toFixed(2))`, `nextDueDate = max(hoje_sp, data_sp(org.trial_ends_at))` (`YYYY-MM-DD` em `America/Sao_Paulo`, Decisão Homologada `2B` que preserva os dias restantes do trial de 7 dias enquanto já gera `invoiceUrl` dentro da janela de 40 dias do Asaas) e omitir `callback` se `successUrl` for `localhost` / `127.0.0.1`.
     - Gravar assinatura `incomplete` inicial via RPC `register_pending_subscription` usando `insert into public.subscriptions ... on conflict (provider, external_subscription_id) do nothing` (jamais sobrescreve evento `SUBSCRIPTION_CREATED` ou `PAYMENT_*` já processado por webhook).
     - Timeout de `10s` por chamada HTTP ao Asaas e retry com backoff em `HTTP 429` para operações idempotentes de leitura.
- **Verificação:** `AUD-TST-01`, `AUD-TST-02`, `AUD-TST-03`.

### `BIL-GW-03` (Alta) — Derivação Determinística de Estado no `AsaasGateway` e Reativação Pós-Dunning

- **Achado no baseline:** `docs/billing-providers.md:20-21` sugere mapear `ACTIVE -> active` e `INACTIVE -> canceled` diretamente, o que no Asaas libera acesso antes da 1ª quitação, mantém acesso perpétuo em `OVERDUE` e impede reativação quando o cliente paga após suspensão por dunning.
- **Requisito:**
  1. Adicionar coluna `subscriptions.inactivation_reason text check (inactivation_reason in ('dunning', 'user_cancel'))`, gravada pelo backend ao enviar `PUT /v3/subscriptions/{id} { status: "INACTIVE" }` e limpa ao reativar.
  2. **Cálculo de período no Asaas:** Interpretar `payment.dueDate` (`YYYY-MM-DD`) em `America/Sao_Paulo`: `periodStart = dueDate 00:00:00 America/Sao_Paulo`, `periodEnd = (dueDate + 1 month | 1 year) 23:59:59 America/Sao_Paulo`, convertidos para `timestamptz`. Ordenar pagamentos por `dueDate desc` e ignorar faturas `PENDING` com `dueDate > hoje (America/Sao_Paulo)` (pré-geradas até 40 dias antes) na classificação de inadimplência ou `incomplete` quando já existe ciclo pago anterior.
  3. **Tabela de Decisão Ordenada — avaliar as linhas em ordem de 1 a 7; a primeira que casar vence:**

| Ordem | Condição observada (`subscription` + `payments` + `inactivation_reason`) | `status` | `cancelAtPeriodEnd` | `pendingInvoiceUrl` |
|---|---|---|---|---|
| 1 | `subscription.deleted === true` ou `404`, **e** há período pago vigente (`latestPaidPeriodEnd > now`) | `active` | `true` | `null` |
| 2 | `subscription.deleted === true`, `404` ou `subscription.status === "EXPIRED"` sem período pago vigente | `canceled` | `false` | `null` |
| 3 | Último pagamento do ciclo em `REFUNDED` / `REFUND_IN_PROGRESS` / `CHARGEBACK_REQUESTED` / `CHARGEBACK_DISPUTE` sem quitação posterior | `canceled` | `false` | `null` |
| 4a | `subscription.status === "INACTIVE"` **e** há pagamento `OVERDUE` em aberto | `paused` | `false` | `oldestOverdue.invoiceUrl` |
| 4b | `subscription.status === "INACTIVE"`, sem `OVERDUE`, **e** `inactivation_reason === "dunning"` | **Reativa no Asaas** (`PUT ACTIVE`), limpa motivo → `active` | `false` | `null` |
| 4c | `subscription.status === "INACTIVE"`, sem `OVERDUE`, **e** `inactivation_reason === "user_cancel"` (ou nulo) | `active` se `latestPaidPeriodEnd > now`, senão `canceled` | `true` se vigente | `null` |
| 5 | Existe qualquer pagamento `OVERDUE` | `past_due` | `false` | `oldestOverdue.invoiceUrl` |
| 6 | Existe pagamento pago (`CONFIRMED` \| `RECEIVED` \| `RECEIVED_IN_CASH`) cobrindo o ciclo atual (`latestPaidPeriodEnd > now`) | `active` | `false` | `nextPending?.invoiceUrl ?? null` |
| 7 | Apenas `PENDING` ou `AWAITING_RISK_ANALYSIS` | `incomplete` | `false` | `initialPending?.invoiceUrl ?? null` |

  4. **`cancelSubscription` (Asaas):** Calcular `hasOverdueDebt` **exclusivamente no servidor** via `fetchSubscription`: se `false`, executar `DELETE /v3/subscriptions/{id}` (apaga faturas futuras `PENDING`, mantendo `active + cancelAtPeriodEnd: true` se houver período pago); se `true`, gravar `inactivation_reason = 'user_cancel'` e enviar `PUT /v3/subscriptions/{id} { status: "INACTIVE" }`.
- **Verificação:** `AUD-TST-02`.

### `BIL-WH-01` (Alta) — Claim Atômico de Eventos, Zero Perda Silenciosa, Snapshot + Outbox em Única RPC e Worker

- **Achado no baseline:** `src/libs/server/billing/webhook.ts:52-83` marca `billing_events` antes de processar e apaga no `catch` (crash/timeout trava o evento para sempre), e nos casos `!sub` (`linha 62`) ou `!orgId` (`linha 66`) retorna `200` (`linha 79`) deixando o evento perdido como processado. Além disso, o upsert e o e-mail (`linhas 70–75`) não são atômicos e `src/constants/finish-checkout-email.ts:8` usa URL hardcoded `https://sassy-hazel.vercel.app/dashboard/subscription`.
- **Requisito:**
  1. Evoluir `public.billing_events` (`payload jsonb not null`, `status check (status in ('processing','processed','failed'))`, `attempts integer`, `last_error text`, `locked_at timestamptz`, `next_retry_at timestamptz`, `processed_at timestamptz`) com a RPC `public.claim_billing_event(p_provider, p_event_id, p_type, p_payload jsonb)`:
     ```sql
     insert into public.billing_events as e
       (provider, external_event_id, type, payload, status, attempts, locked_at)
     values
       (p_provider, p_event_id, p_type, p_payload, 'processing', 1, now())
     on conflict (provider, external_event_id) do update
       set status     = 'processing',
           attempts   = e.attempts + 1,
           locked_at  = now(),
           last_error = null
       where e.status = 'failed'
          or (e.status = 'processing' and e.locked_at < now() - interval '5 minutes')
     returning e.attempts;
     ```
     Nenhuma linha retornada significa evento já processado ou em processamento ativo.
  2. **Zero descarte silencioso + Política HTTP para Asaas:** Autenticação inválida (`Stripe-Signature` ou `asaas-access-token` via `timingSafeEqual`, ou `account.id !== ASAAS_ACCOUNT_ID` quando configurado) retorna `401`. Falha de banco no próprio `claim_billing_event` retorna `500`. **Após persistir o `payload` no claim**, retornar **estritamente `HTTP 200 OK`** (`{ received: true }`, nunca `201` ou `204`) — inclusive quando `!sub` ou `!orgId`, gravando `status = 'failed'` com `last_error` descritivo e `next_retry_at` para o worker interno (evitando que 15 falhas parem a fila do Asaas).
  3. **Verificação cruzada `externalReference` no Asaas:** Se o payload trouxer `externalReference`, conferir que o `orgId` extraído coincide com o `orgId` de `billing_customers`; em divergência, abortar mutação, gravar `status = 'failed'` (`EXTERNAL_REFERENCE_ORG_MISMATCH`) e emitir alerta.
  4. **Upsert + Outbox em única RPC (`apply_subscription_snapshot`):** Trava a `organization` (`FOR UPDATE`), detecta eventual 2ª assinatura ativa distinta na mesma org (gravando incidente no outbox), calcula `past_due_since` na transição de status (`SEC-DB-03`), executa o upsert em `subscriptions` e insere os eventos em `public.domain_outbox` (`dedupe_key text not null unique`, `on conflict (dedupe_key) do nothing`).
  5. **Deduplicação de boas-vindas:** Usar `dedupe_key = 'subscription.activated:' || provider || ':' || external_subscription_id` para impedir e-mail duplo quando o Asaas emitir `PAYMENT_CONFIRMED` (D+0) e depois `PAYMENT_RECEIVED` (D+30) no cartão. Trocar a URL hardcoded de `FINISH_CHECKOUT_EMAIL` por `${NEXT_PUBLIC_PROJECT_URL}/dashboard/subscription`.
  6. **Worker de reprocessamento e outbox:** Rota cron protegida por `CRON_SECRET` reprocessa `billing_events` em `failed` (ou `processing` com lock > 5 min) com backoff exponencial até `MAX_ATTEMPTS = 10` (alertando ao atingir o teto) e consome `domain_outbox`.
- **Verificação:** `AUD-TST-01`, `AUD-TST-02`, `AUD-TST-03`.

### `BIL-UI-01` (Média) — UI Orientada a Capacidades e Limpeza de `@stripe/stripe-js`

- **Achado no baseline:** `src/app/(frontend)/dashboard/subscription/page.tsx:37` renderiza `<ManageBilling />` para qualquer assinatura paga, chamando `/api/v1/payments/portal` (`501` fora do Stripe). `package.json:21` mantém `@stripe/stripe-js` e `.env.example:6` mantém `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` sem nenhuma importação em `src/`.
- **Requisito:**
  1. `GET /api/v1/payments/subscription` retorna `capabilities`, `pendingInvoiceUrl`, `cancelAtPeriodEnd` e `hasBillingProfile`.
  2. Quando `capabilities.invoiceLink === false` (Stripe), o banner de `pendingInvoiceUrl` **nunca** é exibido (mesmo em `incomplete`). Quando `invoiceLink === true` (Asaas) e `pendingInvoiceUrl` existir, exibir link/botão para pagamento ou 2ª via.
  3. Renderizar Portal (`hostedPortal`), Troca de Plano (`inAppPlanChange`), Cancelamento (`inAppCancel`), Retomada (`resume`) e coleta prévia de CPF/CNPJ (`requiresTaxId && !hasBillingProfile`) dirigidos exclusivamente pelas `capabilities`.
  4. Remover `@stripe/stripe-js` de `package.json` e `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` de `.env.example`.
- **Verificação:** `AUD-TST-02`, `AUD-TST-03`.

### `BIL-REC-01` (Alta — Novo na v2.1) — Job Diário de Reconciliação, Dunning e Expiração

- **Achado no baseline:** Toda sincronização de assinaturas depende exclusivamente da entrega de webhooks (`src/libs/server/billing/webhook.ts:37`), sem reconciliação ativa para perda de webhook, término silencioso de ciclo pós-`DELETE` no Asaas ou abandono de assinaturas `incomplete`.
- **Requisito:** Criar rota cron diária `POST /api/v1/cron/reconcile-billing` (autenticada via `Authorization: Bearer ${CRON_SECRET}` com `timingSafeEqual`) executando nesta ordem exata:
  1. **Reconciliar:** Consultar `gateway.fetchSubscription(external_subscription_id)` para toda assinatura em `('incomplete', 'active', 'past_due', 'paused')` e aplicar `apply_subscription_snapshot`.
  2. **Inativar por dunning (Asaas):** Somente após reconciliar, para assinaturas Asaas que sigam em `status = 'past_due'` além de `billing_settings.past_due_grace_days` desde `past_due_since`, gravar `inactivation_reason = 'dunning'`, chamar `PUT /v3/subscriptions/{id} { status: "INACTIVE" }` e atualizar snapshot (`'paused'`).
  3. **Expirar abandonos:** Marcar `checkout_attempts` `pending` expirados como `'abandoned'`; para assinaturas Asaas em `status = 'incomplete'` com idade superior a `billing_settings.incomplete_ttl_days`, confirmar via `fetchSubscription` que permanecem sem pagamento confirmado, chamar `DELETE /v3/subscriptions/{id}` e atualizar para `'canceled'`.
- **Verificação:** `AUD-TST-02`, `AUD-TST-03`.

---

## 5. Operação, Configuração, Documentação e Auditoria (`OPS-*`, `AUD-*`)

### `OPS-ENV-01` (Média) — Validação de Variáveis de Ambiente com Zod

- **Achado no baseline:** Variáveis lidas sem validação (`src/libs/server/billing/index.ts:13`, `src/libs/supabase/server.ts:6-8`).
- **Requisito:** Criar `src/libs/server/env.ts` (`import "server-only"`) validando com `zod`: URLs/chaves Supabase, `NEXT_PUBLIC_PROJECT_URL`, `BILLING_PROVIDER` (`stripe | asaas`), segredos condicionais por provider (`STRIPE_SECRET_KEY` + `STRIPE_WEBHOOK_SECRET` vs `ASAAS_API_KEY` + `ASAAS_WEBHOOK_TOKEN` + `ASAAS_ENVIRONMENT` + opcional `ASAAS_ACCOUNT_ID`), `CRON_SECRET`, `CSP_MODE` (`z.enum(["report-only", "enforce"]).default("report-only")`) e `TRUSTED_PROXY_STRATEGY` (`vercel | cloudflare | none | ^hops:[1-9]$`).
- **Verificação:** `AUD-TST-03`.

### `OPS-ENV-02` (Baixa — Novo na v2.1) — Dependência `zod` e Validação Lazy Compatível com Build

- **Achado no baseline:** `zod` **não** consta em `package.json`, e `.github/workflows/ci.yml:55-65` executa `pnpm run build` fornecendo apenas as chaves do Supabase e `STRIPE_SECRET_KEY` (sem `NEXT_PUBLIC_PROJECT_URL` nem `STRIPE_WEBHOOK_SECRET`). Validação no momento do `import` quebraria o build.
- **Requisito:** Adicionar `zod` em `dependencies` no `package.json` e expor `getServerEnv()` com **avaliação lazy e cache em memória** no primeiro acesso de runtime (suportando `SKIP_ENV_VALIDATION=1` exclusivamente no passo de build do CI se necessário), coberto por testes unitários do schema.
- **Verificação:** `AUD-TST-03`.

### `OPS-MON-01` (Média — Novo na v2.1) — Monitoramento da Fila de Webhooks Asaas e Métricas

- **Achado no baseline:** Não existe alerta caso a fila de webhooks do Asaas seja interrompida (`interrupted: true`) após 15 falhas (com descarte permanente após 14 dias).
- **Requisito:** No cron operacional (quando Asaas estiver ativo), consultar `GET /v3/webhooks` e disparar alerta crítico (log estruturado + e-mail ao operador via `domain_outbox`) se `interrupted === true` ou `enabled === false`. Documentar runbook de reativação manual (`PUT /v3/webhooks/{id} { interrupted: false }` após corrigir causa raiz) e registrar métricas de eventos `failed` por provider, idade do evento `processing` mais antigo e pendências do outbox.
- **Verificação:** `AUD-TST-03`.

### `OPS-DOC-01` (Baixa — Novo na v2.1) — Atualização de `docs/billing-providers.md` e Remoção de `HAS_FREE_TRIAL`

- **Achado no baseline:** `docs/billing-providers.md:10-21` descreve `ASAAS_PRICES` hardcoded e mapeamento ingênuo de status (`INACTIVE -> canceled`); `src/constants/has-free-trial.ts`, `docs/free-trial.md`, `Pricing/index.tsx:5,31` e `useFetchPlans.ts:5,31` mantêm `HAS_FREE_TRIAL` legado (e `docs/free-trial.md` cita `src/constants/FreeTrial.ts`, inexistente).
- **Requisito:** Reescrever `docs/billing-providers.md` alinhado a `BIL-CAT-01`, `BIL-GW-03` e `BIL-WH-01`, e remover `src/constants/has-free-trial.ts`, `docs/free-trial.md` e seus usos em `Pricing/index.tsx` e `useFetchPlans.ts`.
- **Verificação:** `AUD-TST-03` (`pnpm lint`, `pnpm build`).

### `AUD-TST-01` (Alta) — Matriz pgTAP Completa (RLS e RPCs)

O CI deve executar `supabase test db`, validando cada linha a partir da respectiva fase:

| Alvo (Tabela / RPC) | Fase | `anon` | Não-membro | `member` (ativa) | `member` (expirada) | `admin` | `owner` | `service_role` |
|---|---|---|---|---|---|---|---|---|
| `organizations` SELECT | 1 | DENY | DENY | PASS | PASS | PASS | PASS | PASS |
| `organizations` UPDATE (`name`) / (`cnpj`, `trial_ends_at`) | 1 | DENY | DENY | DENY | DENY | PASS / DENY | PASS / DENY | PASS |
| `memberships` INSERT direto (`DOM-ORG-02.1`) | 1 | DENY | DENY | DENY | DENY | **DENY** | **DENY** | PASS |
| `memberships` UPDATE (`user_id` / `org_id`) | 1 | DENY | DENY | DENY | DENY | **DENY** | **DENY** | PASS |
| `memberships` UPDATE (`role`) de `admin`/`owner` ou auto-edição | 1 | DENY | DENY | DENY | DENY | **DENY** | PASS (só `admin`/`member` alheio) | PASS |
| `memberships` DELETE/rebaixamento do último `owner` | 1 | DENY | DENY | DENY | DENY | DENY | **DENY (23514)** | **DENY (23514)** |
| `rpc('_org_effective_plan', org_id)` | 1 | DENY | DENY | DENY | DENY | DENY | DENY | DENY |
| `rpc('org_plan', org_id)` | 1 | **DENY** | **DENY (42501)** | PASS | PASS (`expired`) | PASS | PASS | PASS |
| `rpc('org_has_access', org_id)` | 1 | **DENY** | **`false` (sem erro)** | `true` | `false` | `true`/`false` | `true`/`false` | PASS |
| `rpc('create_organization', name)` | 1 | **DENY** | PASS (autenticado) | PASS | PASS | PASS | PASS | PASS |
| Tabela de negócio SELECT (4 policies) | 1 | DENY | DENY | PASS | PASS | PASS | PASS | PASS |
| Tabela de negócio INSERT / UPDATE / DELETE | 1 | DENY | DENY | PASS | **DENY** | PASS (se ativa) | PASS (se ativa) | PASS |
| `billing_customers`, `billing_events`, `trial_claims`, `trial_claim_releases`, `rate_limits`, `billing_settings` | 1 | DENY | DENY | DENY | DENY | DENY | DENY | PASS |
| `user_consents` SELECT próprio vs terceiro | 2 | DENY | DENY | PASS (próprio) / DENY (3º) | PASS (próprio) | PASS (próprio) | PASS (próprio) | PASS |
| `plans` / `plan_prices` (só `active`) / `plan_entitlements` SELECT | 3 | **PASS** | PASS | PASS | PASS | PASS | PASS | PASS |
| `checkout_attempts` / `domain_outbox` | 3 | DENY | DENY | DENY | DENY | DENY | DENY | PASS |
| `org_billing_profiles` SELECT | 4 | DENY | DENY | **DENY** | **DENY** | PASS | PASS | PASS |
| `org_invitations` SELECT / INSERT (`role='admin'` só `owner`) | 5 | DENY | DENY | DENY | DENY | PASS (só `member`) | PASS | PASS |

### `AUD-TST-02` (Alta) — Suíte de Contrato `PaymentGateway`

Suíte única parametrizada rodando contra `StripeGateway` e `AsaasGateway` com fixtures HTTP:
1. `ensureCustomer`: idempotência (`idempotencyKey` com hash no Stripe; lookup por `externalReference` no Asaas), `422 TAX_ID_REQUIRED` e CNPJ alfanumérico.
2. `startSubscription`: `checkout.sessions.expire` + `expires_at` no Stripe; `incomplete` anterior verificado antes de `DELETE` (aborta `409` se pago) e omissão de `callback` em `localhost` no Asaas.
3. `fetchSubscription` (Asaas): ordem "primeira linha vence", fatura futura `PENDING` (40d antes) ignorada, `OVERDUE` com `subscription.status === "ACTIVE"` -> `past_due`, reativação automática pós-quitação quando `inactivation_reason === 'dunning'` vs encerramento quando `'user_cancel'`.
4. `changePlan`: `externalReference` atualizado no Asaas e plano preservado no webhook seguinte.
5. `cancelSubscription`: cálculo server-side de dívida (`DELETE` vs `INACTIVE`), preservando `active + cancelAtPeriodEnd: true` até `currentPeriodEnd`.
6. Deduplicação em `domain_outbox` (`dedupe_key`) entre `PAYMENT_CONFIRMED` e `PAYMENT_RECEIVED`.

### `AUD-TST-03` (Média) — Testes Unitários, Concorrência e Infraestrutura de CI

- Criar `supabase/config.toml` (ausente hoje em `supabase/`), configurar `.github/workflows/ci.yml` com `supabase/setup-cli`, `supabase start`, `supabase db lint` e `supabase test db`, e remover `--passWithNoTests` de `package.json:11-12`.
- Testes de concorrência para `claim_billing_event` (duas chamadas simultâneas -> só uma retorna `attempts = 1`), recuperação de lock > 5 min, worker de reprocessamento e `apply_subscription_snapshot`.
- Testes unitários para `normalizeCnpj`, `normalizeTaxId` (CPF + CNPJ), `clientIp()`, CSRF `Origin`/`Referer`, `enforceRateLimit` (`fail-open` vs `fail-closed`), `getServerEnv()` lazy e `pnpm catalog:verify`.

---

## 6. Roadmap Faseado Revisado

| Fase | Escopo / IDs | Critério de Saída |
|---|---|---|
| **1 — Segurança DB** | `SEC-DB-01..06`, `DOM-ORG-02.1`, `DOM-ORG-01` (só CNPJ alfanumérico + `release_trial_claim`), `requireActivePlan`, `supabase/config.toml`, `AUD-TST-01` (Fase 1) | `supabase db lint` e pgTAP da Fase 1 verdes no CI; `admin.ts` isolado |
| **2 — Auth, Borda e Env** | `SEC-AUTH-01..04`, `SEC-HTTP-01..03`, `OPS-ENV-01..02` | Recovery via `token_hash`, `signup` corrigido, `user_consents`, CSRF/CSP Report-Only, `env.ts` lazy |
| **3 — Catálogo, Porta e Webhook** | `BIL-CAT-01`, `BIL-GW-01`, `BIL-GW-02` (core + Stripe + `checkout_attempts`), `BIL-WH-01`, `BIL-REC-01` (Stripe), `requireEntitlement`, `AUD-TST-01/03` (Fase 3) | Catálogo DB + `catalog:verify`, `StripeGateway`, claim atômico + outbox + cron core |
| **4 — Asaas e UI** | `DOM-ORG-01` (`tax_id` / `org_billing_profiles`), `BIL-GW-02..03` (Asaas), `BIL-REC-01` (Asaas), `BIL-UI-01`, `OPS-MON-01`, `AUD-TST-02` | `AsaasGateway` completo, dunning/reativação, UI por capacidades, remoção de `@stripe/stripe-js` |
| **5 — Multi-Org** | `DOM-ORG-02` (exceto `.1`), `OPS-DOC-01` | Criação/troca de org, `org_invitations`, `transfer_org_ownership`, docs limpas |

---

## 7. Notas de Verificação no Código-Fonte (`76148c0`)

| Item verificado | Resultado | Localização exata confirmada |
|---|---|---|
| Bug do `signup` sem `return` | **Divergência de linha na v2 corrigida:** arquivo tem 283 linhas; bloco está nas **linhas 97–108**, `finally` nas linhas 144–146 | `src/app/(frontend)/(auth)/signup/page.tsx:97-108,144-146` |
| Recovery PKCE vs `verifyOtp` e `detectSessionInUrl: false` | **Confirmado** | `src/services/auth.ts:39-51`, `src/libs/supabase/client.ts:11`, `src/app/(frontend)/(auth)/new-password/page.tsx:75-85` |
| `create_organization(p_name)` já existe | **Confirmado** (v2 errava ao afirmar inexistência) | `supabase/migrations/20261217000000_orgs_memberships_subscriptions.sql:245-269` |
| `revoke ... from public` sem revogar `anon` | **Confirmado** em 4 funções; `claim_trial` e `rate_limit_hit` já revogam `public, anon, authenticated` | `20261217000000_orgs_memberships_subscriptions.sql:157-162,210,268`; `20261217010000_rate_limits.sql:40` |
| Ausência de `revoke` de coluna em `memberships` | **Confirmado** | `20261217000000_orgs_memberships_subscriptions.sql:293-320` |
| Ordenação de `subscriptions` por `created_at desc` e template `for all` | **Confirmado** | `20261217000000_orgs_memberships_subscriptions.sql:141,336-338`, `src/services/billing.ts:29` |
| Perda de eventos em `webhook.ts` (`!sub` / `!orgId`) | **Confirmado** (retorna `200` na linha 79 sem desmarcar) | `src/libs/server/billing/webhook.ts:52-83` |
| Rotas OAuth duplicadas e import não usado `clientIp` | **Confirmado** (`oauth/route.ts` e `oauth/signin/route.ts` idênticos) | `src/app/(backend)/api/v1/auth/oauth/{route,signin/route}.ts`, `new-password/route.ts:4` |
| Importadores de `supabaseServerClient` | **Confirmado (5 arquivos)** | `payments/{checkout,portal}/route.ts:7`, `orgs/trial/route.ts:7`, `libs/server/rateLimit.ts:4`, `libs/server/billing/webhook.ts:4` |
| `@stripe/stripe-js` e `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` sem uso | **Confirmado (0 usos em `src/`)** | `package.json:21`, `.env.example:6` |
| Datadog RUM no browser (`us5.datadoghq.com`) | **Confirmado** | `src/libs/datadog.ts:14`, `src/app/(frontend)/layout.tsx:36` |
| Ausência de `zod`, envs parciais no build CI, ausência de `supabase/config.toml` e versão lockada `@supabase/supabase-js` | **Confirmado** (`package.json` pede `^2.49.4`, `pnpm-lock.yaml` resolve `2.106.2`) | `package.json:23`, `.github/workflows/ci.yml:56-66`, `pnpm-lock.yaml:4812`, `supabase/` |
| `HAS_FREE_TRIAL` legado e `docs/billing-providers.md` | **Confirmado** (`docs/free-trial.md` cita `FreeTrial.ts` inexistente) | `src/constants/has-free-trial.ts`, `docs/free-trial.md`, `docs/billing-providers.md` |

---

## 8. Decisões de Produto e Arquitetura Homologadas

1. **Upgrade de Plano no Asaas (`BIL-GW-01` → `1A`):** Upgrade imediato via cobrança avulsa pró-rata (`POST /v3/payments`), promovendo o plano apenas após confirmação do webhook (dispensa de micro-diferença `< R$ 5,00`).
2. **Assinatura Asaas durante Trial ativo (`BIL-GW-02` → `2B`):** `nextDueDate = max(hoje_sp, data_sp(trial_ends_at))` em `America/Sao_Paulo`, preservando integralmente o trial de 7 dias com geração imediata da `invoiceUrl`.
3. **Modo CSP (`SEC-HTTP-03` → `3A`):** `X-Frame-Options: DENY` / `frame-ancestors 'none'` e demais headers ativos desde o dia 1; CSP completa controlada por `CSP_MODE` (`report-only` default, `enforce` via env em produção).
4. **Estratégia de Migration no PR #1 (`4B`):** Migrations reescritas de forma limpa in-place por domínio antes do merge em `main`.

---

## 9. Changelog v2 → v2.1

- **`SEC-DB-01` (Alterado):** Inclui revogação de `anon` em `create_organization(text)` e documentação de `set local role` / `request.jwt.claims` para pgTAP.
- **`SEC-DB-02` (Alterado):** Introduz `_org_effective_plan` sem exceções, `org_has_access` livre de `42501`, 4 policies separadas no template e separa `requireActivePlan` (Fase 1) de `requireEntitlement` (Fase 3).
- **`SEC-DB-03` (Alterado):** Unifica representação canônica (`active + cancel_at_period_end`), cria `past_due_since`, `billing_settings` e ordenação única por `tier_rank`.
- **`SEC-DB-04` (Alterado):** Estende sanitização `btrim` + 1–120 para `create_organization` e constraint de `organizations.name`.
- **`SEC-DB-05` (Alterado):** Lista explicitamente os 5 arquivos que importam `supabaseServerClient` para migração para `admin.ts`.
- **`SEC-DB-06` (Novo):** Restringe `UPDATE` de `memberships` à coluna `role`, proíbe auto-edição, impõe hierarquia `owner > admin > member` e cria trigger contra remoção do último `owner` (Fase 1).
- **`SEC-AUTH-01` (Alterado):** Corrige linhas (`97–108`) do `signup/page.tsx`, adota `token_hash` + `verifyOtp({ type: "recovery" })` como primário para funcionar entre dispositivos, rejeita `type !== "recovery"` e remove rota `oauth/route.ts` duplicada.
- **`SEC-AUTH-02` / `SEC-AUTH-04` (Alterado + Novo):** Define validação de `amr` (`recovery`/`otp` < 10 min), prefere `reauthenticate()` + nonce nativo e cria `public.user_consents` para bloqueio/registro LGPD server-side.
- **`SEC-HTTP-01` / `SEC-HTTP-02` / `SEC-HTTP-03` (Alterado + Novo):** Alinha regex `^hops:[1-9]$`, documenta premissas Vercel/Cloudflare, corrige isenções CSRF para `/api/v1/payments/webhooks` e `/cron/**`, migra Stripe para `/webhooks/stripe`, introduz CSP `Report-Only` com nonce/Datadog e exige `fail-closed` seletivo.
- **`DOM-ORG-01` (Alterado):** Remove preenchimento automático de `tax_id` no trial, adiciona `release_trial_claim`, fallback para `lookupCnpj` alfanumérico e isola `tax_id` em `org_billing_profiles` (LGPD).
- **`DOM-ORG-02` (Alterado):** Corrige achado reconhecendo `create_organization` existente, adiciona rota/UI/cota para ela e move `DOM-ORG-02.1` (drop insert em `memberships`) para a Fase 1.
- **`BIL-CAT-01` (Alterado):** Troca unicidade por índice único parcial `where active`, adiciona `subscriptions.plan_price_id`, libera RLS `SELECT` pública do catálogo, valida `currency` e cria `pnpm catalog:verify`.
- **`BIL-GW-01` (Alterado):** Define `NormalizedEvent`, exige atualização de `externalReference` no `changePlan` Asaas e documenta política de downgrade/upgrade.
- **`BIL-GW-02` (Alterado):** Remove `pg_advisory_xact_lock`, cria `checkout_attempts` com unique parcial, adiciona `expires_at` + `sessions.expire` no Stripe, `POST /payments/resume`, checagem prévia de `incomplete` pago no Asaas e `on conflict do nothing` na criação local.
- **`BIL-GW-03` (Alterado):** Define regra "primeira linha vence", fuso `America/Sao_Paulo`, `inactivation_reason` (`dunning` vs `user_cancel`), reativação automática pós-dunning e cálculo server-side de `hasOverdueDebt`.
- **`BIL-WH-01` (Alterado):** Cria RPC `claim_billing_event` com `payload jsonb`, `HTTP 200` após claim, cross-check `externalReference`, RPC única `apply_subscription_snapshot`, `dedupe_key` em `domain_outbox` e worker de reprocessamento.
- **`BIL-REC-01` (Novo):** Job cron diário de reconciliação, inativação pós-carência (após reconciliar) e limpeza de `incomplete`/`checkout_attempts`.
- **`BIL-UI-01` (Alterado):** Garante `invoiceLink: false` ocultando banner no Stripe e confirma remoção segura de `@stripe/stripe-js`.
- **`OPS-ENV-02`, `OPS-MON-01`, `OPS-DOC-01` (Novos):** Adição de `zod` com validação lazy para não quebrar o CI build, monitoramento da fila `GET /v3/webhooks` do Asaas e limpeza de `docs/billing-providers.md` / `HAS_FREE_TRIAL`.
- **`AUD-TST-01..03` & Roadmap (Alterados):** Marca fases em cada linha pgTAP, adiciona novos casos de contrato e concorrência, inclui `supabase/config.toml` no CI e corrige dependências quebradas entre fases.
