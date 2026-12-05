-- Dedicated additive schema: no visitor tokens, authentication tables, or site content.
CREATE TABLE IF NOT EXISTS support_chat_conversations (
  id uuid PRIMARY KEY,
  visitor_key text NOT NULL UNIQUE CHECK (visitor_key ~ '^[0-9a-f]{64}$'),
  visitor_name text NOT NULL CHECK (length(btrim(visitor_name)) BETWEEN 1 AND 120),
  visitor_name_provided boolean NOT NULL DEFAULT false,
  visitor_contact text NOT NULL DEFAULT '' CHECK (length(visitor_contact) <= 254),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_message_at timestamptz,
  visitor_read_sequence bigint NOT NULL DEFAULT 0 CHECK (visitor_read_sequence BETWEEN 0 AND 9007199254740991),
  staff_read_sequence bigint NOT NULL DEFAULT 0 CHECK (staff_read_sequence BETWEEN 0 AND 9007199254740991),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed'))
);
ALTER TABLE support_chat_conversations ADD COLUMN IF NOT EXISTS visitor_name_provided boolean NOT NULL DEFAULT false;
-- Recognize names supplied before this flag existed without changing message snapshots.
UPDATE support_chat_conversations SET visitor_name_provided = true
  WHERE visitor_name_provided = false AND visitor_name <> 'Посетитель ' || left(id::text, 6);
CREATE INDEX IF NOT EXISTS support_chat_conversations_activity_idx ON support_chat_conversations (last_message_at DESC, id);
CREATE INDEX IF NOT EXISTS support_chat_conversations_status_activity_idx ON support_chat_conversations (status, last_message_at DESC, id);

CREATE TABLE IF NOT EXISTS support_chat_messages (
  id uuid PRIMARY KEY,
  conversation_id uuid NOT NULL REFERENCES support_chat_conversations(id) ON DELETE RESTRICT,
  sequence bigint GENERATED ALWAYS AS IDENTITY (MAXVALUE 9007199254740991) UNIQUE NOT NULL,
  body text NOT NULL CHECK (length(btrim(body)) BETWEEN 1 AND 4000),
  sender_type text NOT NULL CHECK (sender_type IN ('visitor', 'staff')),
  sender_id text NOT NULL CHECK (length(sender_id) BETWEEN 1 AND 120),
  sender_name text NOT NULL CHECK (length(btrim(sender_name)) >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  client_message_id uuid,
  UNIQUE (conversation_id, sender_type, sender_id, client_message_id)
);
CREATE INDEX IF NOT EXISTS support_chat_messages_conversation_sequence_idx ON support_chat_messages (conversation_id, sequence);
CREATE INDEX IF NOT EXISTS support_chat_messages_unread_idx ON support_chat_messages (conversation_id, sender_type, sequence);

-- Preserve legacy staff login snapshots; visitor names retain their own bound.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'support_chat_messages'::regclass
    AND conname = 'support_chat_messages_sender_name_check' AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%<= 120%') THEN
    ALTER TABLE support_chat_messages DROP CONSTRAINT support_chat_messages_sender_name_check;
    ALTER TABLE support_chat_messages ADD CONSTRAINT support_chat_messages_sender_name_check CHECK (length(btrim(sender_name)) >= 1);
  END IF;
END $$;
