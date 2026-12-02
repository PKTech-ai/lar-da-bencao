-- Link para classificar o extrato: quem escolhe "mensalidade de trabalhador" escolhe também o trabalhador e o mês
-- da mensalidade. Ao lançar as classificadas, a Tesouraria registra o recebimento na contribuição dele (ficha
-- financeira, tela Contribuições) e concilia a linha com ela (lib/treasury-share.ts).
-- Se a ficha do trabalhador for excluída antes, a linha só perde o trabalhador (volta a "falta o trabalhador").

begin;

alter table app.bank_statement_lines
  add column if not exists class_worker_id uuid,
  add column if not exists class_month text check (class_month is null or class_month ~ '^(19|20|21)[0-9]{2}-(0[1-9]|1[0-2])$');
alter table app.bank_statement_lines drop constraint if exists bank_statement_lines_class_worker_id_fkey;
alter table app.bank_statement_lines add constraint bank_statement_lines_class_worker_id_fkey
  foreign key (class_worker_id) references app.workers(id) on delete set null;
alter table app.bank_statement_lines drop constraint if exists bank_statement_lines_class_worker;
alter table app.bank_statement_lines add constraint bank_statement_lines_class_worker
  check (class_kind = 'contribution' or (class_worker_id is null and class_month is null));

commit;
