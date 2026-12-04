-- Per-user UI theme preference synced across devices (NULL = default Nocturne).
ALTER TABLE user ADD COLUMN theme TEXT;
