-- RN-ESC-001 ampliada — quem trabalha na Mediúnica da quarta não trabalha na da sexta da mesma semana (nem o contrário).
-- Antes valia só para o psicofônico; agora vale para toda a Mediúnica (dirigente, passista e psicofônico).
-- Exceção: autorização da coordenação da Doutrina, por pessoa e por semana, com motivo.
-- * Semana de segunda a domingo (date_trunc('week')), mesmo quando vira o mês ou o ano. Segunda e domingo não entram.
-- * O modelo da escala vive no código (lib/doutrina-scale.ts); aqui a Mediúnica é reconhecida pelo rótulo gravado
--   ("MEDIÚNICA → ..."), e um teste do código garante que só ela usa esse rótulo na quarta e na sexta.
-- * Só confere a linha que mudou de pessoa, data ou função: dados antigos aparecem como pendência na Conferência.

begin;

create table if not exists app.scale_week_authorizations (
  department_key text not null default 'doutrina' references app.departments(key),
  worker_id uuid not null references app.workers(id) on delete cascade,
  week_start date not null check (extract(isodow from week_start) = 1),
  reason text not null check (char_length(btrim(reason)) between 3 and 200),
  authorized_by uuid not null references app.users(id),
  authorized_at timestamptz not null default now(),
  primary key (department_key, worker_id, week_start)
);

grant select, insert, update, delete on app.scale_week_authorizations to lar_app;

create or replace function app.scale_assignment_guard()
returns trigger
language plpgsql
set search_path = app, pg_temp
as $$
declare
  v_label text;
  v_date date;
begin
  if new.worker_id is null then
    return null;
  end if;
  if tg_op = 'UPDATE' and new.worker_id is not distinct from old.worker_id
     and new.work_date = old.work_date and new.role_label = old.role_label then
    return null;
  end if;
  if not exists (select 1 from app.scale_months m where m.id = new.scale_month_id and m.status <> 'deleted') then
    return null;
  end if;

  -- Mesma trava das rotas (lib/doutrina-data.ts → lockScales): uma escrita de escala por vez.
  perform pg_advisory_xact_lock(hashtext('escala:doutrina'));

  select a.role_label into v_label
    from app.scale_assignments a
    join app.scale_months m on m.id = a.scale_month_id
   where a.worker_id = new.worker_id and a.work_date = new.work_date and a.id <> new.id and m.status <> 'deleted'
   limit 1;
  if found then
    raise exception using errcode = 'LB409',
      message = format('Este trabalhador já está escalado em %s nesta data. Ninguém exerce duas funções na mesma data: tire-o de lá antes.', v_label);
  end if;

  if new.role_label like 'MEDIÚNICA → %' and extract(isodow from new.work_date) in (3, 5)
     and not exists (select 1 from app.scale_week_authorizations x
                      where x.department_key = 'doutrina' and x.worker_id = new.worker_id
                        and x.week_start = date_trunc('week', new.work_date)::date) then
    select a.work_date into v_date
      from app.scale_assignments a
      join app.scale_months m on m.id = a.scale_month_id
     where a.worker_id = new.worker_id and a.id <> new.id and m.status <> 'deleted'
       and a.role_label like 'MEDIÚNICA → %' and extract(isodow from a.work_date) in (3, 5)
       and a.work_date <> new.work_date
       and date_trunc('week', a.work_date) = date_trunc('week', new.work_date)
     order by a.work_date
     limit 1;
    if found then
      raise exception using errcode = 'LB409',
        message = 'Este trabalhador já está escalado na Mediúnica de '
          || case extract(isodow from v_date) when 3 then 'quarta-feira' else 'sexta-feira' end
          || ' (' || to_char(v_date, 'DD/MM') || ') desta semana. Quem trabalha na Mediúnica da quarta não trabalha na da sexta '
          || 'da mesma semana, nem o contrário, a não ser com autorização da Doutrina.';
    end if;
  end if;
  return null;
end;
$$;

commit;
