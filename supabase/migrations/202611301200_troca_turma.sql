-- Troca de turma do evangelizando: a matrícula continua indo para a turma da idade em 30/06, mas a coordenação
-- pode escolher outra turma do mesmo departamento. A escolha vale só no ano gravado em `class_group_override_year`
-- (nos outros anos, e na renovação para o ano seguinte, volta a valer a turma da idade). A regra vive em
-- lib/education.ts (chosenGroup) e lib/evangelizando-schema.ts (pickGroup); os grants da tabela já cobrem as colunas.

begin;

alter table app.evangelizandos
  add column if not exists class_group_override text check (class_group_override is null or char_length(class_group_override) between 1 and 60),
  add column if not exists class_group_override_year integer check (class_group_override_year between 2000 and 2100);

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'evangelizandos_class_group_override_pair') then
    alter table app.evangelizandos add constraint evangelizandos_class_group_override_pair
      check ((class_group_override is null) = (class_group_override_year is null));
  end if;
end $$;

commit;
