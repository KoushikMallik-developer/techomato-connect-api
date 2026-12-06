CREATE TABLE files (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  conversation_id bigint NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  uploader_id bigint NOT NULL REFERENCES users(id),
  message_id bigint REFERENCES messages(id) ON DELETE SET NULL, -- NULL until sent; unsent uploads are cleaned up
  name text NOT NULL,
  size bigint NOT NULL,
  mime text NOT NULL,
  storage_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX files_message ON files (message_id);
CREATE INDEX files_conversation ON files (conversation_id, id);
CREATE INDEX files_orphans ON files (created_at) WHERE message_id IS NULL;
