-- Step 7 (A01, TDD §4 / §9): a staff identity realm separate from consumer
-- Firebase accounts. Password (scrypt) + mandatory TOTP, server-side sessions,
-- one-time recovery codes. Hand-written.

CREATE TABLE staff_credentials (
  staff_id             uuid PRIMARY KEY REFERENCES staff(id),
  password_hash        text NOT NULL,
  must_change_password boolean NOT NULL DEFAULT true,
  totp_secret          text,                 -- AES-256-GCM sealed, never returned after enrolment
  totp_confirmed_at    timestamptz(3),
  totp_last_step       bigint,               -- replay protection: a code works once
  recovery_code_hashes text[] NOT NULL DEFAULT '{}',
  failed_attempts      int NOT NULL DEFAULT 0,
  locked_until         timestamptz(3),
  updated_at           timestamptz(3) NOT NULL DEFAULT now()
);

CREATE TABLE staff_sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  staff_id     uuid NOT NULL REFERENCES staff(id),
  token_hash   text NOT NULL UNIQUE,
  stage        text NOT NULL,
  created_at   timestamptz(3) NOT NULL DEFAULT now(),
  expires_at   timestamptz(3) NOT NULL,
  last_seen_at timestamptz(3) NOT NULL DEFAULT now(),
  mfa_at       timestamptz(3),
  revoked_at   timestamptz(3),
  user_agent   text,
  CONSTRAINT staff_sessions_stage_ck CHECK (stage IN ('MFA_PENDING', 'ACTIVE')),
  CONSTRAINT staff_sessions_mfa_ck CHECK ((stage = 'ACTIVE') = (mfa_at IS NOT NULL))
);
CREATE INDEX staff_sessions_staff_idx ON staff_sessions (staff_id);

CREATE UNIQUE INDEX staff_email_uq ON staff (lower(email));

-- Least privilege roles (TDD §4). Permissions are checked by the API, never the web app.
INSERT INTO admin_roles (code, permissions) VALUES
  ('SUPPORT', '["dashboard.read","users.read","groups.read","groups.case_view","tickets.read","tickets.write","disputes.resolve","account_requests.manage"]'),
  ('OPERATIONS', '["dashboard.read","users.read","groups.read","jobs.read","jobs.retry","flags.read","audit.read"]'),
  ('PLATFORM_ADMIN', '["dashboard.read","users.read","users.suspend","groups.read","groups.case_view","groups.freeze","tickets.read","tickets.write","disputes.resolve","account_requests.manage","jobs.read","jobs.retry","flags.read","flags.write","staff.manage","audit.read","audit.export"]')
ON CONFLICT (code) DO UPDATE SET permissions = EXCLUDED.permissions;
