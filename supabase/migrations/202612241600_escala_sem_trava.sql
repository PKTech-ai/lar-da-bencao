-- Conflito de escala não trava mais nada (pedido do Marcel em 24/12/2026): a pessoa pode ficar em duas funções na mesma
-- data ou na Mediúnica de quarta e de sexta da mesma semana. A tela mostra o conflito em vermelho nos dois lugares
-- (lib/doutrina-scale.ts → findConflicts) e quem monta a escala decide. A autorização da Doutrina continua, opcional:
-- registra o motivo e tira o vermelho.

begin;

drop trigger if exists scale_assignments_guard on app.scale_assignments;
drop function if exists app.scale_assignment_guard();

commit;
