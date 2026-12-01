-- Excluir extrato: a Tesouraria pode apagar o extrato importado de um mês (linhas e arquivo original)
-- para importar de novo, por exemplo quando entrou o arquivo errado ou no formato errado.
-- Só com o caixa do mês aberto; a exclusão fica no Dedo-duro (lib/treasury.ts › deleteStatement).

begin;

grant delete on app.bank_statements, app.bank_statement_lines to lar_app;

commit;
