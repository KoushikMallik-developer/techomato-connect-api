-- Sorted member ids joined by ",": one direct conversation per set of people. NULL for channels.
ALTER TABLE conversations ADD COLUMN dm_key text UNIQUE;
