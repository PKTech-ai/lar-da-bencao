-- Nome na escala: como o trabalhador aparece na escala de trabalho (folha impressa, PDF, tela da escala,
-- trabalhadores fixos e Culto no Lar). Fica na ficha e o Administrador pode editar.
-- Automático: primeiro e último nome ("Adalberto Flandes Luciano" → "Adalberto Luciano"). Partícula antes do
-- último nome vai junto ("Maria de Jesus") e Filho/Júnior/Neto... levam o sobrenome anterior ("João da Silva Filho").
-- Se outro trabalhador já usa o nome automático, fica o nome completo, para ninguém ser confundido na folha.
-- A mesma regra vive em lib/person-name.ts (defaultScaleName), usada só para a ficha mostrar o nome enquanto se digita.
-- Nome digitado pelo Administrador é respeitado como está, mesmo repetido.

begin;

alter table app.workers
  add column if not exists scale_name text check (scale_name is null or char_length(scale_name) between 1 and 160);

create or replace function app.scale_name_default(p_full_name text)
returns text
language plpgsql
immutable
set search_path = app, pg_temp
as $$
declare
  v_words text[] := regexp_split_to_array(btrim(regexp_replace(coalesce(p_full_name, ''), '\s+', ' ', 'g')), ' ');
  v_n integer := coalesce(array_length(v_words, 1), 0);
  v_start integer;
begin
  if v_n <= 2 then
    return array_to_string(v_words, ' ');
  end if;
  v_start := v_n;
  if lower(v_words[v_n]) = any (array['filho','filha','neto','neta','junior','júnior','jr','jr.','sobrinho','sobrinha','segundo','ii','iii','iv'])
     and v_start - 1 > 1 then
    v_start := v_start - 1;
  end if;
  if v_start - 1 > 1 and lower(v_words[v_start - 1]) = any (array['de','da','do','das','dos','di','du','del']) then
    v_start := v_start - 1;
  end if;
  return v_words[1] || ' ' || array_to_string(v_words[v_start:v_n], ' ');
end $$;

-- Fichas que já existem: nome automático; quem repete o nome automático de outro fica com o nome completo.
with candidates as (
  select id, full_name, app.scale_name_default(full_name) as candidate,
         count(*) over (partition by lower(app.scale_name_default(full_name))) as same
    from app.workers
   where scale_name is null
)
update app.workers w
   set scale_name = case when c.same > 1 then c.full_name else c.candidate end
  from candidates c
 where c.id = w.id
   and not exists (select 1 from app.workers o where o.scale_name is not null and lower(o.scale_name) = lower(c.candidate));

update app.workers set scale_name = full_name where scale_name is null;

-- Em branco (ou igual ao automático): preenche o automático; se outro trabalhador já usa esse nome, o nome completo.
create or replace function app.workers_fill_scale_name()
returns trigger
language plpgsql
set search_path = app, pg_temp
as $$
declare
  v_auto text;
begin
  new.scale_name := nullif(btrim(regexp_replace(coalesce(new.scale_name, ''), '\s+', ' ', 'g')), '');
  v_auto := app.scale_name_default(new.full_name);
  if new.scale_name is null or new.scale_name = v_auto then
    if exists (select 1 from app.workers w where w.id <> new.id and lower(w.scale_name) = lower(v_auto)) then
      new.scale_name := new.full_name;
    else
      new.scale_name := v_auto;
    end if;
  end if;
  return new;
end $$;

drop trigger if exists workers_fill_scale_name on app.workers;
create trigger workers_fill_scale_name
  before insert or update of full_name, scale_name on app.workers
  for each row execute function app.workers_fill_scale_name();

commit;
