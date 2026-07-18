-- Схема облачной синхронизации Vocabulary Collector.
-- Уже применена к проекту qadbervhggpkrxxmiewt (миграция create_vocab_words);
-- файл хранится для справки и переноса на другой проект.

create table if not exists public.vocab_words (
  id uuid primary key,
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  word text not null,
  translation text not null default '',
  context text not null default '',
  url text not null default '',
  title text not null default '',
  phonetic text not null default '',
  source_lang text not null default '',
  variants jsonb not null default '[]'::jsonb,
  definitions jsonb not null default '[]'::jsonb,
  srs jsonb not null default '{}'::jsonb,
  added_at bigint not null default 0,
  updated_at bigint not null default 0,
  deleted_at bigint
);

alter table public.vocab_words enable row level security;

create policy "vocab_select_own" on public.vocab_words
  for select using (auth.uid() = user_id);
create policy "vocab_insert_own" on public.vocab_words
  for insert with check (auth.uid() = user_id);
create policy "vocab_update_own" on public.vocab_words
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "vocab_delete_own" on public.vocab_words
  for delete using (auth.uid() = user_id);

create index if not exists vocab_words_user_updated
  on public.vocab_words (user_id, updated_at);
