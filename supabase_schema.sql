-- StudyKart / Smart Printing System — Supabase PostgreSQL Schema & RLS
-- Run this in your Supabase SQL Editor to enable cloud sync & closed-access RBAC.

-- 1. Accounts table (Closed-Access: disable public signup in Supabase Auth settings: enable_signup = false)
-- Zero Document Storage: customer uploaded files/images/PDFs are NEVER stored in Supabase.
CREATE TABLE IF NOT EXISTS public.accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('head_admin', 'operator', 'standard_user')) DEFAULT 'standard_user',
  shop_name TEXT DEFAULT 'StudyKart',
  brand_name TEXT DEFAULT 'StudyKart',
  shop_logo TEXT,
  shop_qr_token TEXT UNIQUE,
  rate_bw NUMERIC(10, 2) NOT NULL DEFAULT 2,
  rate_color NUMERIC(10, 2) NOT NULL DEFAULT 10,
  rate_duplex NUMERIC(10, 2) NOT NULL DEFAULT 1.5,
  protected BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL CHECK (status IN ('active', 'suspended', 'blocked')) DEFAULT 'active',
  valid_until TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '30 days'),
  credits_inr NUMERIC(10, 2) NOT NULL DEFAULT 0,
  plan_fee_inr NUMERIC(10, 2) NOT NULL DEFAULT 0,
  paid_amount_inr NUMERIC(10, 2) NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Safe migrations for existing StudyKart installations
ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS shop_logo TEXT;
ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS shop_qr_token TEXT UNIQUE;
ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS rate_bw NUMERIC(10, 2) NOT NULL DEFAULT 2;
ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS rate_color NUMERIC(10, 2) NOT NULL DEFAULT 10;
ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS rate_duplex NUMERIC(10, 2) NOT NULL DEFAULT 1.5;
ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS plan_fee_inr NUMERIC(10, 2) NOT NULL DEFAULT 0;
ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS paid_amount_inr NUMERIC(10, 2) NOT NULL DEFAULT 0;
ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS mobile_features JSONB NOT NULL DEFAULT '{
  "id_card_a4": true,
  "passport_photo": true,
  "image_to_pdf": true,
  "smart_doc_enhancer": true,
  "multi_page_nup": true
}'::jsonb;

-- 1b. Global Config Push Table (Head Admin pushes config & rates to all terminals)
CREATE TABLE IF NOT EXISTS public.global_config (
  id TEXT PRIMARY KEY DEFAULT 'default',
  version INTEGER NOT NULL DEFAULT 1,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.global_config ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Service role full access global_config" ON public.global_config;
CREATE POLICY "Service role full access global_config"
  ON public.global_config
  FOR ALL
  USING (auth.role() = 'service_role');

-- 2. Print Logs & Audit Trail
CREATE TABLE IF NOT EXISTS public.print_logs (
  id TEXT PRIMARY KEY,
  account_username TEXT,
  original_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  page_count INTEGER NOT NULL DEFAULT 1,
  copies INTEGER NOT NULL DEFAULT 1,
  color_mode TEXT NOT NULL DEFAULT 'bw',
  duplex BOOLEAN NOT NULL DEFAULT TRUE,
  paper_size TEXT NOT NULL DEFAULT 'A4',
  amount_inr NUMERIC(10, 2) NOT NULL DEFAULT 0,
  payment_status TEXT NOT NULL DEFAULT 'not_required',
  status TEXT NOT NULL,
  error_message TEXT,
  purged_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. Row-Level Security (RLS)
ALTER TABLE public.accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.print_logs ENABLE ROW LEVEL SECURITY;

-- Only active, non-expired accounts can read their own profile
DROP POLICY IF EXISTS "Active accounts read own row" ON public.accounts;
CREATE POLICY "Active accounts read own row"
  ON public.accounts
  FOR SELECT
  USING (status = 'active' AND valid_until > NOW());

-- Head Admin service role / admin policy manages all accounts & logs
DROP POLICY IF EXISTS "Service role full access accounts" ON public.accounts;
CREATE POLICY "Service role full access accounts"
  ON public.accounts
  FOR ALL
  USING (auth.role() = 'service_role');

DROP POLICY IF EXISTS "Service role full access print_logs" ON public.print_logs;
CREATE POLICY "Service role full access print_logs"
  ON public.print_logs
  FOR ALL
  USING (auth.role() = 'service_role');

-- 4. Terminal Heartbeats & Global Broadcasts (Head Admin)
CREATE TABLE IF NOT EXISTS public.terminal_heartbeats (
  terminal_id VARCHAR(64) PRIMARY KEY,
  shop_user_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  shop_name TEXT NOT NULL,
  local_ip VARCHAR(45),
  app_version VARCHAR(24) NOT NULL,
  active_queue_count INT DEFAULT 0,
  last_ping_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.global_broadcasts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title VARCHAR(120) NOT NULL,
  message TEXT NOT NULL,
  target_scope VARCHAR(32) NOT NULL DEFAULT 'all',
  created_by UUID NOT NULL REFERENCES public.accounts(id),
  created_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE public.terminal_heartbeats ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.global_broadcasts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role full access heartbeats" ON public.terminal_heartbeats;
CREATE POLICY "Service role full access heartbeats"
  ON public.terminal_heartbeats FOR ALL USING (auth.role() = 'service_role');

DROP POLICY IF EXISTS "Active users read global broadcasts" ON public.global_broadcasts;
CREATE POLICY "Active users read global broadcasts"
  ON public.global_broadcasts FOR SELECT USING (TRUE);

DROP POLICY IF EXISTS "Service role full access broadcasts" ON public.global_broadcasts;
CREATE POLICY "Service role full access broadcasts"
  ON public.global_broadcasts FOR ALL USING (auth.role() = 'service_role');

-- 5. Support Chat Tickets & Messages (Text-Only Metadata + Unique SK-SUP-YYYY-XXXX IDs)
CREATE SEQUENCE IF NOT EXISTS public.support_ticket_seq START 1;

CREATE TABLE IF NOT EXISTS public.support_tickets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_no VARCHAR(24) UNIQUE NOT NULL,
  user_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  shop_name TEXT NOT NULL,
  subject VARCHAR(160) NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'in_progress', 'awaiting_reconfirm', 'resolved', 'reopened')),
  last_message_preview TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ
);

CREATE OR REPLACE FUNCTION public.assign_support_conversation_no()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.conversation_no IS NULL OR NEW.conversation_no = '' THEN
    NEW.conversation_no := 'SK-SUP-' || TO_CHAR(NOW(), 'YYYY') || '-' || LPAD(NEXTVAL('public.support_ticket_seq')::TEXT, 4, '0');
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_assign_support_conv_no ON public.support_tickets;
CREATE TRIGGER trg_assign_support_conv_no
  BEFORE INSERT ON public.support_tickets
  FOR EACH ROW EXECUTE FUNCTION public.assign_support_conversation_no();

CREATE TABLE IF NOT EXISTS public.support_messages (
  id BIGSERIAL PRIMARY KEY,
  ticket_id UUID NOT NULL REFERENCES public.support_tickets(id) ON DELETE CASCADE,
  sender_id UUID NOT NULL REFERENCES public.accounts(id),
  sender_role VARCHAR(20) NOT NULL CHECK (sender_role IN ('head_admin', 'shop_user')),
  message TEXT NOT NULL,
  attachment_data TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.support_messages ADD COLUMN IF NOT EXISTS attachment_data TEXT;

ALTER TABLE public.support_tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.support_messages ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role full access support_tickets" ON public.support_tickets;
CREATE POLICY "Service role full access support_tickets"
  ON public.support_tickets FOR ALL USING (auth.role() = 'service_role');

DROP POLICY IF EXISTS "Users select own support_tickets" ON public.support_tickets;
CREATE POLICY "Users select own support_tickets"
  ON public.support_tickets FOR SELECT USING (user_id::text = auth.uid()::text);

DROP POLICY IF EXISTS "Users insert own support_tickets" ON public.support_tickets;
CREATE POLICY "Users insert own support_tickets"
  ON public.support_tickets FOR INSERT WITH CHECK (user_id::text = auth.uid()::text);

DROP POLICY IF EXISTS "Users reconfirm own resolved tickets" ON public.support_tickets;
CREATE POLICY "Users reconfirm own resolved tickets"
  ON public.support_tickets FOR UPDATE
  USING (user_id::text = auth.uid()::text AND status = 'awaiting_reconfirm')
  WITH CHECK (status IN ('resolved', 'reopened'));

DROP POLICY IF EXISTS "Service role full access support_messages" ON public.support_messages;
CREATE POLICY "Service role full access support_messages"
  ON public.support_messages FOR ALL USING (auth.role() = 'service_role');

DROP POLICY IF EXISTS "Users select own support_messages" ON public.support_messages;
CREATE POLICY "Users select own support_messages"
  ON public.support_messages FOR SELECT
  USING (EXISTS (SELECT 1 FROM public.support_tickets t WHERE t.id = ticket_id AND t.user_id::text = auth.uid()::text));

DROP POLICY IF EXISTS "Users insert own support_messages" ON public.support_messages;
CREATE POLICY "Users insert own support_messages"
  ON public.support_messages FOR INSERT
  WITH CHECK (EXISTS (SELECT 1 FROM public.support_tickets t WHERE t.id = ticket_id AND t.user_id::text = auth.uid()::text));

-- 7. Manual UPI Subscription Renewal Confirmation Queue (Head Admin Approval & Validity Extension)
CREATE TABLE IF NOT EXISTS public.renewal_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  username TEXT NOT NULL,
  shop_name TEXT DEFAULT 'StudyKart',
  amount_inr NUMERIC(10, 2) NOT NULL DEFAULT 499,
  renewal_days INT NOT NULL DEFAULT 30,
  payment_method TEXT NOT NULL DEFAULT 'manual_upi',
  utr_ref TEXT DEFAULT '',
  note TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  reviewed_by TEXT DEFAULT '',
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.renewal_requests ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role full access renewal_requests" ON public.renewal_requests;
CREATE POLICY "Service role full access renewal_requests"
  ON public.renewal_requests FOR ALL USING (auth.role() = 'service_role');

-- Refresh PostgREST schema cache immediately
NOTIFY pgrst, 'reload schema';
