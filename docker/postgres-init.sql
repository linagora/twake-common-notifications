-- One role owns the tables and migrates, another serves and owns nothing, so
-- row level security binds it.
create role twake_notifications_owner login password 'owner';
create role twake_notifications login password 'serving';
create database twake_notifications owner twake_notifications_owner;
