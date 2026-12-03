BEGIN;

ALTER TABLE app_users
  ADD COLUMN IF NOT EXISTS staff_status VARCHAR(16) NOT NULL DEFAULT 'active';
ALTER TABLE app_users
  DROP CONSTRAINT IF EXISTS app_users_staff_status_check;
ALTER TABLE app_users
  ADD CONSTRAINT app_users_staff_status_check
  CHECK (staff_status IN ('active','suspended','disabled'));
UPDATE app_users SET staff_status=CASE WHEN active THEN 'active' ELSE 'disabled' END
WHERE role NOT IN ('owner','admin','parent','student');

CREATE TABLE IF NOT EXISTS staff_private_profiles (
  user_id UUID PRIMARY KEY REFERENCES app_users(id) ON DELETE CASCADE,
  encrypted_profile TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS staff_private_documents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  storage_key TEXT NOT NULL UNIQUE,
  original_name VARCHAR(255) NOT NULL,
  content_type VARCHAR(100) NOT NULL,
  byte_size BIGINT NOT NULL CHECK (byte_size > 0),
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS staff_private_documents_user_idx
  ON staff_private_documents(user_id, uploaded_at DESC);

COMMIT;
