-- Istorija izmjena rezultata i poništavanje pogrešnog unosa.
-- Pokreni jednom u Supabase -> SQL Editor, poslije schema.sql (i na novoj i na postojećoj bazi).
-- Može se pokrenuti više puta bez štete.

-- Svaka izmjena tabele scores ostavlja jedan red: za 'update' i 'delete' čuva se
-- vrijednost PRIJE izmjene, a za 'insert' samo to da rezultata ranije nije bilo.
-- Bez stranih ključeva, da istorija preživi i brisanje igrača ili igrice.
create table if not exists public.scores_history (
  id bigint generated always as identity primary key,
  player_id uuid not null,
  game_id uuid not null,
  day date not null,
  op text not null check (op in ('insert', 'update', 'delete')),
  score numeric,
  max_score numeric,
  raw_text text,
  updated_at timestamptz,
  changed_at timestamptz not null default now()
);
create index if not exists scores_history_key_idx
  on public.scores_history (player_id, game_id, day, id desc);

alter table public.scores_history enable row level security;
drop policy if exists "read scores history" on public.scores_history;
create policy "read scores history" on public.scores_history
  for select to anon, authenticated using (true);
grant select on public.scores_history to anon, authenticated;
revoke insert, update, delete on public.scores_history from anon, authenticated;

-- Bilježi i izmjene napravljene ručno u Table Editoru, ne samo one iz aplikacije.
create or replace function public.log_score_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  -- undo_score vraća staru vrijednost i to se ne bilježi kao nova izmjena.
  if current_setting('app.skip_history', true) = '1' then
    return null;
  end if;
  if tg_op = 'INSERT' then
    insert into public.scores_history (player_id, game_id, day, op)
      values (new.player_id, new.game_id, new.day, 'insert');
  elsif tg_op = 'UPDATE' then
    if new.score = old.score and new.max_score = old.max_score
       and new.raw_text is not distinct from old.raw_text then
      return null;
    end if;
    insert into public.scores_history
      (player_id, game_id, day, op, score, max_score, raw_text, updated_at)
      values (old.player_id, old.game_id, old.day, 'update',
              old.score, old.max_score, old.raw_text, old.updated_at);
  else
    insert into public.scores_history
      (player_id, game_id, day, op, score, max_score, raw_text, updated_at)
      values (old.player_id, old.game_id, old.day, 'delete',
              old.score, old.max_score, old.raw_text, old.updated_at);
  end if;
  return null;
end;
$$;

drop trigger if exists scores_history_trg on public.scores;
create trigger scores_history_trg
  after insert or update or delete on public.scores
  for each row execute function public.log_score_change();

-- Poništava posljednju izmjenu sopstvenog rezultata za dati dan i igricu:
-- vraća prethodnu vrijednost, a ako je posljednja izmjena bila prvi unos, briše ga.
-- Svaki poziv ide jedan korak unazad. Vraća 'nothing' kad nema šta da se poništi.
create or replace function public.undo_score(
  p_player uuid, p_pin text, p_game uuid, p_day date
)
returns text
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  status text;
  h public.scores_history;
begin
  status := public.check_pin(p_player, p_pin);
  if status <> 'ok' then
    return status;
  end if;
  select * into h from public.scores_history
    where player_id = p_player and game_id = p_game and day = p_day
    order by id desc
    limit 1
    for update;
  if not found then
    return 'nothing';
  end if;
  perform set_config('app.skip_history', '1', true);
  if h.op = 'insert' then
    delete from public.scores
      where player_id = p_player and game_id = p_game and day = p_day;
  else
    insert into public.scores (player_id, game_id, day, score, max_score, raw_text, updated_at)
      values (p_player, p_game, p_day, h.score, h.max_score, h.raw_text,
              coalesce(h.updated_at, now()))
    on conflict (player_id, game_id, day) do update
      set score = excluded.score,
          max_score = excluded.max_score,
          raw_text = excluded.raw_text,
          updated_at = excluded.updated_at;
  end if;
  delete from public.scores_history where id = h.id;
  perform set_config('app.skip_history', '', true);
  return 'ok';
end;
$$;

revoke execute on function public.log_score_change() from public, anon, authenticated;
revoke execute on function public.undo_score(uuid, text, uuid, date) from public;
grant execute on function public.undo_score(uuid, text, uuid, date) to anon, authenticated;

-- Da aplikacija odmah vidi novu tabelu i funkciju.
notify pgrst, 'reload schema';
