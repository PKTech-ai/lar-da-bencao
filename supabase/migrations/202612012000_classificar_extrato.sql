-- Link para classificar o extrato: a Tesouraria gera um link do mês com senha de 6 números (vale 7 dias, pode ser
-- cancelado; 5 senhas erradas cancelam o link). Pelo link, quem recebeu (ex.: o administrativo) vê só as linhas a
-- conciliar daquele mês e escolhe a conta do plano de contas (ou "mensalidade de trabalhador") com uma observação.
-- A classificação não lança nada: a Tesouraria confere e lança (lib/treasury-share.ts).

begin;

create table if not exists app.bank_statement_shares (
  id uuid primary key default gen_random_uuid(),
  reference_month text not null check (reference_month ~ '^(19|20|21)[0-9]{2}-(0[1-9]|1[0-2])$'),
  recipient text not null check (char_length(recipient) between 2 and 80),
  token_hash text not null unique,
  pin_hash text not null,
  failed_attempts integer not null default 0,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  revoked_by uuid references app.users(id),
  revoke_reason text not null default '' check (char_length(revoke_reason) <= 120),
  created_at timestamptz not null default now(),
  created_by uuid references app.users(id)
);
create index if not exists bank_statement_shares_month on app.bank_statement_shares (reference_month);
grant select, insert, update on app.bank_statement_shares to lar_app;

alter table app.bank_statement_lines
  add column if not exists class_kind text check (class_kind in ('account', 'contribution')),
  add column if not exists class_account_code text references app.financial_accounts(code),
  add column if not exists class_note text not null default '' check (char_length(class_note) <= 300),
  add column if not exists classified_at timestamptz,
  add column if not exists classified_share uuid references app.bank_statement_shares(id),
  add column if not exists classified_name text not null default '' check (char_length(classified_name) <= 80);
alter table app.bank_statement_lines drop constraint if exists bank_statement_lines_class_account;
alter table app.bank_statement_lines add constraint bank_statement_lines_class_account
  check ((class_kind = 'account' and class_account_code is not null) or (class_kind is distinct from 'account' and class_account_code is null));

commit;
