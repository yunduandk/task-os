-- Add email verification codes table for passwordless authentication
CREATE TABLE IF NOT EXISTS email_verification_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL,
  code TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT 'login',
  attempts INTEGER NOT NULL DEFAULT 0,
  is_used BOOLEAN NOT NULL DEFAULT false,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  used_at TIMESTAMPTZ
);

-- Add index for email lookup
CREATE INDEX IF NOT EXISTS email_verification_codes_email_idx ON email_verification_codes(email, created_at);

COMMENT ON TABLE email_verification_codes IS 'Email verification codes for passwordless authentication';
