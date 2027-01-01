-- Sangam WhatsApp Desk — migration 03: auto-create a profile row on every new sign-up.
-- Without this a brand-new account has no profiles row, so the dashboard can't place the user.
-- Run in the Supabase SQL editor after 02_messaging.sql. Idempotent.

create or replace function handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id) values (new.id) on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function handle_new_user();
