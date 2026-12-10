-- Slack parity, batch 2: channel bookmarks and personal sidebar sections.
CREATE TABLE bookmarks (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  conversation_id bigint NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  title text NOT NULL,
  url text NOT NULL,
  created_by bigint REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX bookmarks_conversation ON bookmarks (conversation_id, id);

-- A person's own sidebar sections ("Projects", "Clients"); a conversation sits in at most one of them.
CREATE TABLE sidebar_sections (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  position int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sidebar_sections_user ON sidebar_sections (user_id, position, id);

-- Deleting a section puts its conversations back where they were.
ALTER TABLE members ADD COLUMN section_id bigint REFERENCES sidebar_sections(id) ON DELETE SET NULL;
