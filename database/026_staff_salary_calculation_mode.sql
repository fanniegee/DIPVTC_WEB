BEGIN;

CREATE TABLE IF NOT EXISTS staff_salary_calculation_modes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  staff_user_id UUID NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  calculation_mode VARCHAR(16) NOT NULL CHECK (calculation_mode IN ('manual', 'calculator')),
  effective_from_month DATE NOT NULL CHECK (EXTRACT(DAY FROM effective_from_month) = 1),
  changed_by UUID REFERENCES app_users(id) ON DELETE SET NULL,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (staff_user_id, effective_from_month)
);

ALTER TABLE staff_salary_payments
  ADD COLUMN IF NOT EXISTS calculation_mode VARCHAR(16) NOT NULL DEFAULT 'manual';

CREATE INDEX IF NOT EXISTS staff_salary_modes_staff_month_idx
  ON staff_salary_calculation_modes(staff_user_id, effective_from_month DESC);

COMMIT;