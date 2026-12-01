-- Regras do extrato: "histórico que começa com 'Tarifa Pix' (saída) vai para a conta 2.12.02". Nasce no lote da tela
-- Extrato Bancário; ao importar o extrato do mês, as linhas a conciliar que batem com uma regra viram lançamento
-- (com a data, o valor e o documento da linha, origem Banco) já conciliado. A linha guarda a regra que a conciliou.
-- Apagar a regra não mexe nos lançamentos nem nas conciliações feitas (lib/treasury-rules.ts).

begin;

create table if not exists app.bank_statement_rules (
  id uuid primary key default gen_random_uuid(),
  pattern text not null check (char_length(pattern) between 4 and 120),
  pattern_key text not null check (char_length(pattern_key) between 4 and 120),
  direction text not null check (direction in ('in', 'out')),
  account_code text not null references app.financial_accounts(code),
  cost_center text not null check (char_length(cost_center) between 1 and 80),
  payment_method text not null check (char_length(payment_method) between 1 and 40),
  created_at timestamptz not null default now(),
  created_by uuid references app.users(id),
  updated_at timestamptz not null default now(),
  updated_by uuid references app.users(id)
);
create unique index if not exists bank_statement_rules_key on app.bank_statement_rules (direction, pattern_key);
grant select, insert, update, delete on app.bank_statement_rules to lar_app;

alter table app.bank_statement_lines add column if not exists rule_id uuid references app.bank_statement_rules(id) on delete set null;

commit;
