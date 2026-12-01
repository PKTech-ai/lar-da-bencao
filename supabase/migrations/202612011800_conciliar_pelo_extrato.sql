-- Conciliar pelo extrato: além do lançamento do caixa, a linha do extrato pode ser vinculada à contribuição
-- de um trabalhador (a contribuição recebida já entra como receita do mês, sem lançamento manual; vincular
-- a ela evita contar o mesmo Pix duas vezes). Cada contribuição concilia com uma linha só, e a linha aponta
-- para um lançamento OU para uma contribuição (lib/treasury.ts › reconcileLine).

begin;

alter table app.bank_statement_lines add column if not exists contribution_id uuid references app.treasury_contributions(id);
create unique index if not exists bank_statement_lines_contribution on app.bank_statement_lines (contribution_id) where contribution_id is not null;
alter table app.bank_statement_lines drop constraint if exists bank_statement_lines_one_link;
alter table app.bank_statement_lines add constraint bank_statement_lines_one_link check (entry_id is null or contribution_id is null);

commit;
