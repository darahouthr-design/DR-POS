-- ============================================================================
-- DR-POS Hybrid Architecture: Supabase Hot Operational Store & Realtime Hub
-- Run this SQL once in Supabase Dashboard -> SQL Editor
-- ============================================================================

-- 1. Products & Live Inventory
CREATE TABLE IF NOT EXISTS public.drpos_products (
  owner_uid TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  image_url TEXT NOT NULL DEFAULT '',
  cost_price NUMERIC(14, 4) NOT NULL DEFAULT 0,
  selling_price NUMERIC(14, 4) NOT NULL DEFAULT 0,
  promotion NUMERIC(14, 4) NOT NULL DEFAULT 0,
  stock INTEGER NOT NULL DEFAULT 0,
  barcode TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  warehouse TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  operator_email TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT '',
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner_uid, id)
);

CREATE INDEX IF NOT EXISTS idx_drpos_products_sort
  ON public.drpos_products (owner_uid, sort_order ASC, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_drpos_products_operator
  ON public.drpos_products (owner_uid, operator_email);

-- 2. Hot POS Orders
CREATE TABLE IF NOT EXISTS public.drpos_orders (
  owner_uid TEXT NOT NULL,
  id TEXT NOT NULL,
  order_number TEXT NOT NULL,
  date TEXT NOT NULL DEFAULT '',
  time TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT '',
  customer_name TEXT NOT NULL DEFAULT '',
  customer_phone TEXT NOT NULL DEFAULT '',
  customer_address TEXT NOT NULL DEFAULT '',
  store_name TEXT NOT NULL DEFAULT '',
  group_name TEXT NOT NULL DEFAULT '',
  staff_name TEXT NOT NULL DEFAULT '',
  staff_name_lower TEXT NOT NULL DEFAULT '',
  warehouse TEXT NOT NULL DEFAULT '',
  payment_status TEXT NOT NULL DEFAULT 'paid' CHECK (payment_status IN ('paid', 'unpaid')),
  due_date TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  items JSONB NOT NULL DEFAULT '[]'::jsonb,
  subtotal_amount NUMERIC(14, 4) NOT NULL DEFAULT 0,
  discount_type TEXT NOT NULL DEFAULT 'amount' CHECK (discount_type IN ('amount', 'percent')),
  discount_value NUMERIC(14, 4) NOT NULL DEFAULT 0,
  discount_amount NUMERIC(14, 4) NOT NULL DEFAULT 0,
  total_amount NUMERIC(14, 4) NOT NULL DEFAULT 0,
  total_cost NUMERIC(14, 4) NOT NULL DEFAULT 0,
  created_by_email TEXT NOT NULL DEFAULT '',
  operator_email TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT '',
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner_uid, id)
);

CREATE INDEX IF NOT EXISTS idx_drpos_orders_created
  ON public.drpos_orders (owner_uid, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_drpos_orders_sync
  ON public.drpos_orders (owner_uid, server_updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_drpos_orders_operator_date
  ON public.drpos_orders (owner_uid, operator_email, date DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_drpos_orders_payment
  ON public.drpos_orders (owner_uid, payment_status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_drpos_orders_staff
  ON public.drpos_orders (owner_uid, staff_name_lower, created_at DESC);

-- 3. Staff Directory
CREATE TABLE IF NOT EXISTS public.drpos_staff (
  owner_uid TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  photo_url TEXT NOT NULL DEFAULT '',
  position TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT '',
  operator_email TEXT NOT NULL DEFAULT '',
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner_uid, id)
);

CREATE INDEX IF NOT EXISTS idx_drpos_staff_owner
  ON public.drpos_staff (owner_uid, created_at DESC);

-- 4. Price Records
CREATE TABLE IF NOT EXISTS public.drpos_price_records (
  owner_uid TEXT NOT NULL,
  id TEXT NOT NULL,
  product_name TEXT NOT NULL,
  image_url TEXT NOT NULL DEFAULT '',
  prices JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at TEXT NOT NULL DEFAULT '',
  operator_email TEXT NOT NULL DEFAULT '',
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner_uid, id)
);

CREATE INDEX IF NOT EXISTS idx_drpos_price_records_owner
  ON public.drpos_price_records (owner_uid, updated_at DESC);

-- 5. Stock Replenishment Logs
CREATE TABLE IF NOT EXISTS public.drpos_stock_logs (
  owner_uid TEXT NOT NULL,
  id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  product_name TEXT NOT NULL,
  added_quantity INTEGER NOT NULL DEFAULT 0,
  previous_stock INTEGER NOT NULL DEFAULT 0,
  new_stock INTEGER NOT NULL DEFAULT 0,
  warehouse TEXT NOT NULL DEFAULT '',
  date TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT '',
  operator_email TEXT NOT NULL DEFAULT '',
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner_uid, id)
);

CREATE INDEX IF NOT EXISTS idx_drpos_stock_logs_created
  ON public.drpos_stock_logs (owner_uid, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_drpos_stock_logs_sync
  ON public.drpos_stock_logs (owner_uid, server_updated_at DESC);

-- 6. Problem Customers
CREATE TABLE IF NOT EXISTS public.drpos_problem_customers (
  owner_uid TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  normalized_phone TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  source_order_id TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT '',
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner_uid, id)
);

CREATE INDEX IF NOT EXISTS idx_drpos_problem_customers_owner
  ON public.drpos_problem_customers (owner_uid, created_at DESC);

-- 7. High-Frequency Sale Presence (100% offloaded from Firestore!)
CREATE TABLE IF NOT EXISTS public.drpos_sale_presence (
  owner_uid TEXT NOT NULL,
  id TEXT NOT NULL,
  sale_name TEXT NOT NULL,
  sale_key TEXT NOT NULL,
  owner_admin_email TEXT NOT NULL DEFAULT '',
  online BOOLEAN NOT NULL DEFAULT FALSE,
  active_page TEXT NOT NULL DEFAULT 'dashboard',
  device_type TEXT NOT NULL DEFAULT 'desktop',
  logged_in_at TEXT NOT NULL DEFAULT '',
  last_seen_at TEXT NOT NULL DEFAULT '',
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner_uid, id)
);

CREATE INDEX IF NOT EXISTS idx_drpos_sale_presence_owner
  ON public.drpos_sale_presence (owner_uid, online DESC, last_seen_at DESC);

-- 8. High-Frequency Sale Activity Logs (100% offloaded from Firestore!)
CREATE TABLE IF NOT EXISTS public.drpos_sale_activity_logs (
  owner_uid TEXT NOT NULL,
  id TEXT NOT NULL,
  sale_name TEXT NOT NULL,
  sale_key TEXT NOT NULL,
  owner_admin_email TEXT NOT NULL DEFAULT '',
  action_type TEXT NOT NULL,
  target_id TEXT NOT NULL DEFAULT '',
  order_number TEXT NOT NULL DEFAULT '',
  customer_name TEXT NOT NULL DEFAULT '',
  amount NUMERIC(14, 4),
  summary TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT '',
  server_created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner_uid, id)
);

CREATE INDEX IF NOT EXISTS idx_drpos_sale_activity_created
  ON public.drpos_sale_activity_logs (owner_uid, created_at DESC);

-- 9. Cross-Database Deletion Tombstones
CREATE TABLE IF NOT EXISTS public.drpos_tombstones (
  owner_uid TEXT NOT NULL,
  kind TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  deleted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '7 days'),
  PRIMARY KEY (owner_uid, kind, doc_id)
);

CREATE INDEX IF NOT EXISTS idx_drpos_tombstones_lookup
  ON public.drpos_tombstones (owner_uid, kind, deleted_at DESC);

-- 10. Workspace Settings, Admin Profiles (Switch Account), & License Sync
CREATE TABLE IF NOT EXISTS public.drpos_workspace_settings (
  owner_uid TEXT PRIMARY KEY,
  owner_email TEXT NOT NULL DEFAULT '',
  settings JSONB,
  license JSONB,
  updated_at TEXT NOT NULL DEFAULT '',
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- Strict Row Level Security (Server Service Role Only)
-- Direct anon/authenticated PostgREST access is denied by default.
-- All API requests are verified against Firebase Auth on /api/supabase.
-- ============================================================================

ALTER TABLE public.drpos_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.drpos_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.drpos_staff ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.drpos_price_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.drpos_stock_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.drpos_problem_customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.drpos_sale_presence ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.drpos_sale_activity_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.drpos_tombstones ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.drpos_workspace_settings ENABLE ROW LEVEL SECURITY;

GRANT USAGE ON SCHEMA public TO service_role;

REVOKE ALL ON TABLE
  public.drpos_products,
  public.drpos_orders,
  public.drpos_staff,
  public.drpos_price_records,
  public.drpos_stock_logs,
  public.drpos_problem_customers,
  public.drpos_sale_presence,
  public.drpos_sale_activity_logs,
  public.drpos_tombstones,
  public.drpos_workspace_settings
FROM PUBLIC, anon, authenticated;

GRANT ALL PRIVILEGES ON TABLE
  public.drpos_products,
  public.drpos_orders,
  public.drpos_staff,
  public.drpos_price_records,
  public.drpos_stock_logs,
  public.drpos_problem_customers,
  public.drpos_sale_presence,
  public.drpos_sale_activity_logs,
  public.drpos_tombstones,
  public.drpos_workspace_settings
TO service_role;

GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO service_role;

-- ============================================================================
-- Atomic PL/pgSQL RPC Functions (Row-level FOR UPDATE locking, zero overselling)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.create_pos_order_atomic(
  p_owner_uid TEXT,
  p_order_id TEXT,
  p_order_number TEXT,
  p_date TEXT,
  p_time TEXT,
  p_created_at TEXT,
  p_customer_name TEXT,
  p_customer_phone TEXT,
  p_customer_address TEXT,
  p_store_name TEXT,
  p_group_name TEXT,
  p_staff_name TEXT,
  p_default_warehouse TEXT,
  p_payment_status TEXT,
  p_due_date TEXT,
  p_note TEXT,
  p_items JSONB,
  p_discount_type TEXT,
  p_discount_value NUMERIC,
  p_created_by_email TEXT,
  p_operator_email TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_req RECORD;
  v_prod public.drpos_products%ROWTYPE;
  v_item JSONB;
  v_pid TEXT;
  v_qty INTEGER;
  v_catalog_price NUMERIC;
  v_unit_price NUMERIC;
  v_subtotal NUMERIC := 0;
  v_total_cost NUMERIC := 0;
  v_discount_type TEXT := CASE WHEN p_discount_type = 'percent' THEN 'percent' ELSE 'amount' END;
  v_discount_val NUMERIC := GREATEST(0, COALESCE(p_discount_value, 0));
  v_discount_amt NUMERIC := 0;
  v_final_total NUMERIC := 0;
  v_built_items JSONB := '[]'::jsonb;
  v_first_warehouse TEXT := COALESCE(p_default_warehouse, '');
  v_updated_products JSONB := '[]'::jsonb;
  v_order_row public.drpos_orders%ROWTYPE;
  v_next_stock INTEGER;
  v_pay_status TEXT := CASE WHEN p_payment_status = 'unpaid' THEN 'unpaid' ELSE 'paid' END;
BEGIN
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'DRPOS_ERR:កន្ត្រកទំនិញទទេ! សូមជ្រើសរើសទំនិញជាមុនសិន។';
  END IF;

  -- Lock products in deterministic sorted productId order to avoid deadlocks and verify total qty
  FOR v_req IN
    SELECT
      elem->>'productId' AS pid,
      SUM(GREATEST(0, FLOOR(COALESCE((elem->>'quantity')::NUMERIC, 0))))::INTEGER AS total_qty
    FROM jsonb_array_elements(p_items) AS elem
    GROUP BY elem->>'productId'
    ORDER BY elem->>'productId' ASC
  LOOP
    IF v_req.pid IS NULL OR v_req.pid = '' OR v_req.total_qty <= 0 THEN
      RAISE EXCEPTION 'DRPOS_ERR:ទិន្នន័យទំនិញមិនត្រឹមត្រូវ។';
    END IF;

    SELECT * INTO v_prod
    FROM public.drpos_products
    WHERE owner_uid = p_owner_uid AND id = v_req.pid
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'DRPOS_ERR:មិនអាចរក្សាទុកការបញ្ជាទិញបានទេ៖ រកមិនឃើញទំនិញ "%" ក្នុងឃ្លាំងស្តុកទេ។', v_req.pid;
    END IF;

    IF v_prod.stock <= 0 THEN
      RAISE EXCEPTION 'DRPOS_ERR:ទំនិញ "%" អស់ពីស្តុកហើយ! មិនអនុញ្ញាតឱ្យបញ្ជាទិញជាដាច់ខាត។', v_prod.name;
    END IF;

    IF v_prod.stock < v_req.total_qty THEN
      RAISE EXCEPTION 'DRPOS_ERR:ស្តុកទំនិញ "%" មិនគ្រប់គ្រាន់ទេ (នៅសល់ %)។', v_prod.name, GREATEST(0, v_prod.stock);
    END IF;

    v_next_stock := GREATEST(0, v_prod.stock - v_req.total_qty);

    UPDATE public.drpos_products
    SET stock = v_next_stock,
        updated_at = p_created_at,
        server_updated_at = NOW()
    WHERE owner_uid = p_owner_uid AND id = v_prod.id
    RETURNING * INTO v_prod;

    v_updated_products := v_updated_products || jsonb_build_array(
      jsonb_build_object(
        'id', v_prod.id,
        'name', v_prod.name,
        'imageUrl', v_prod.image_url,
        'costPrice', v_prod.cost_price,
        'sellingPrice', v_prod.selling_price,
        'promotion', v_prod.promotion,
        'stock', v_prod.stock,
        'barcode', v_prod.barcode,
        'category', v_prod.category,
        'warehouse', v_prod.warehouse,
        'sortOrder', v_prod.sort_order,
        'updatedAt', v_prod.updated_at,
        'operatorEmail', NULLIF(v_prod.operator_email, '')
      )
    );
  END LOOP;

  -- Build authoritative line items & totals using live product pricing
  FOR v_item IN SELECT value FROM jsonb_array_elements(p_items)
  LOOP
    v_pid := v_item->>'productId';
    v_qty := FLOOR(COALESCE((v_item->>'quantity')::NUMERIC, 0))::INTEGER;

    SELECT * INTO v_prod
    FROM public.drpos_products
    WHERE owner_uid = p_owner_uid AND id = v_pid;

    v_catalog_price := ROUND(GREATEST(0, v_prod.selling_price - COALESCE(v_prod.promotion, 0)), 4);
    IF (v_item ? 'customUnitPrice') AND (v_item->>'customUnitPrice') IS NOT NULL AND (v_item->>'customUnitPrice') <> '' THEN
      v_unit_price := ROUND(GREATEST(0, (v_item->>'customUnitPrice')::NUMERIC), 4);
    ELSE
      v_unit_price := v_catalog_price;
    END IF;

    IF v_first_warehouse = '' AND v_prod.warehouse <> '' THEN
      v_first_warehouse := v_prod.warehouse;
    END IF;

    v_subtotal := v_subtotal + (v_unit_price * v_qty);
    v_total_cost := v_total_cost + (v_prod.cost_price * v_qty);

    IF ABS(v_unit_price - v_catalog_price) > 0.0001 THEN
      v_built_items := v_built_items || jsonb_build_array(
        jsonb_build_object(
          'productId', v_prod.id,
          'productName', v_prod.name,
          'quantity', v_qty,
          'unitPrice', v_unit_price,
          'catalogUnitPrice', v_catalog_price,
          'costPrice', v_prod.cost_price,
          'warehouse', v_prod.warehouse
        )
      );
    ELSE
      v_built_items := v_built_items || jsonb_build_array(
        jsonb_build_object(
          'productId', v_prod.id,
          'productName', v_prod.name,
          'quantity', v_qty,
          'unitPrice', v_unit_price,
          'costPrice', v_prod.cost_price,
          'warehouse', v_prod.warehouse
        )
      );
    END IF;
  END LOOP;

  v_subtotal := ROUND(v_subtotal, 4);
  v_total_cost := ROUND(v_total_cost, 4);

  IF v_discount_type = 'percent' THEN
    v_discount_val := LEAST(100, ROUND(v_discount_val, 2));
    v_discount_amt := LEAST(v_subtotal, ROUND(v_subtotal * (v_discount_val / 100.0), 4));
  ELSE
    v_discount_val := ROUND(v_discount_val, 4);
    v_discount_amt := LEAST(v_subtotal, v_discount_val);
  END IF;

  v_final_total := GREATEST(0, ROUND(v_subtotal - v_discount_amt, 4));

  INSERT INTO public.drpos_orders (
    owner_uid, id, order_number, date, time, created_at,
    customer_name, customer_phone, customer_address,
    store_name, group_name, staff_name, staff_name_lower, warehouse,
    payment_status, due_date, note, items,
    subtotal_amount, discount_type, discount_value, discount_amount,
    total_amount, total_cost, created_by_email, operator_email, updated_at, server_updated_at
  )
  VALUES (
    p_owner_uid, p_order_id, p_order_number, p_date, p_time, p_created_at,
    p_customer_name, p_customer_phone, p_customer_address,
    p_store_name, p_group_name, p_staff_name, LOWER(TRIM(p_staff_name)), v_first_warehouse,
    v_pay_status, p_due_date, p_note, v_built_items,
    v_subtotal, v_discount_type, v_discount_val, v_discount_amt,
    v_final_total, v_total_cost, LOWER(TRIM(p_created_by_email)), LOWER(TRIM(p_operator_email)), p_created_at, NOW()
  )
  RETURNING * INTO v_order_row;

  RETURN jsonb_build_object(
    'order', jsonb_build_object(
      'id', v_order_row.id,
      'orderNumber', v_order_row.order_number,
      'date', v_order_row.date,
      'time', v_order_row.time,
      'createdAt', v_order_row.created_at,
      'customerName', v_order_row.customer_name,
      'customerPhone', v_order_row.customer_phone,
      'customerAddress', v_order_row.customer_address,
      'storeName', v_order_row.store_name,
      'groupName', v_order_row.group_name,
      'staffName', v_order_row.staff_name,
      'warehouse', v_order_row.warehouse,
      'paymentStatus', v_order_row.payment_status,
      'dueDate', v_order_row.due_date,
      'note', v_order_row.note,
      'items', v_order_row.items,
      'subtotalAmount', v_order_row.subtotal_amount,
      'discountType', v_order_row.discount_type,
      'discountValue', v_order_row.discount_value,
      'discountAmount', v_order_row.discount_amount,
      'totalAmount', v_order_row.total_amount,
      'totalCost', v_order_row.total_cost,
      'createdByEmail', v_order_row.created_by_email,
      'operatorEmail', v_order_row.operator_email
    ),
    'updatedProducts', v_updated_products
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.update_pos_order_atomic(
  p_owner_uid TEXT,
  p_order_id TEXT,
  p_now_iso TEXT,
  p_patch JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_existing public.drpos_orders%ROWTYPE;
  v_prod public.drpos_products%ROWTYPE;
  v_pid TEXT;
  v_old_qty INTEGER;
  v_new_qty INTEGER;
  v_delta INTEGER;
  v_next_stock INTEGER;
  v_has_items BOOLEAN := (p_patch ? 'items') AND jsonb_typeof(p_patch->'items') = 'array';
  v_item JSONB;
  v_final_items JSONB := '[]'::jsonb;
  v_updated_products JSONB := '[]'::jsonb;
  v_subtotal NUMERIC := 0;
  v_total_cost NUMERIC := 0;
  v_discount_type TEXT;
  v_discount_val NUMERIC;
  v_discount_amt NUMERIC;
  v_total_amount NUMERIC;
  v_unit_price NUMERIC;
  v_cost_price NUMERIC;
  v_next_status TEXT;
  v_order_row public.drpos_orders%ROWTYPE;
BEGIN
  SELECT * INTO v_existing
  FROM public.drpos_orders
  WHERE owner_uid = p_owner_uid AND id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'DRPOS_ERR:រកមិនឃើញការបញ្ជាទិញនេះទេ។';
  END IF;

  v_next_status := CASE
    WHEN COALESCE(p_patch->>'paymentStatus', v_existing.payment_status) = 'unpaid' THEN 'unpaid'
    ELSE 'paid'
  END;

  IF NOT v_has_items THEN
    UPDATE public.drpos_orders
    SET date = COALESCE(p_patch->>'date', v_existing.date),
        time = COALESCE(p_patch->>'time', v_existing.time),
        customer_name = COALESCE(p_patch->>'customerName', v_existing.customer_name),
        customer_phone = COALESCE(p_patch->>'customerPhone', v_existing.customer_phone),
        customer_address = COALESCE(p_patch->>'customerAddress', v_existing.customer_address),
        store_name = COALESCE(p_patch->>'storeName', v_existing.store_name),
        group_name = COALESCE(p_patch->>'groupName', v_existing.group_name),
        staff_name = COALESCE(p_patch->>'staffName', v_existing.staff_name),
        staff_name_lower = LOWER(TRIM(COALESCE(p_patch->>'staffName', v_existing.staff_name))),
        payment_status = v_next_status,
        due_date = COALESCE(p_patch->>'dueDate', v_existing.due_date),
        note = COALESCE(p_patch->>'note', v_existing.note),
        updated_at = p_now_iso,
        server_updated_at = NOW()
    WHERE owner_uid = p_owner_uid AND id = p_order_id
    RETURNING * INTO v_order_row;

    RETURN jsonb_build_object(
      'order', jsonb_build_object(
        'id', v_order_row.id,
        'orderNumber', v_order_row.order_number,
        'date', v_order_row.date,
        'time', v_order_row.time,
        'createdAt', v_order_row.created_at,
        'customerName', v_order_row.customer_name,
        'customerPhone', v_order_row.customer_phone,
        'customerAddress', v_order_row.customer_address,
        'storeName', v_order_row.store_name,
        'groupName', v_order_row.group_name,
        'staffName', v_order_row.staff_name,
        'warehouse', v_order_row.warehouse,
        'paymentStatus', v_order_row.payment_status,
        'dueDate', v_order_row.due_date,
        'note', v_order_row.note,
        'items', v_order_row.items,
        'subtotalAmount', v_order_row.subtotal_amount,
        'discountType', v_order_row.discount_type,
        'discountValue', v_order_row.discount_value,
        'discountAmount', v_order_row.discount_amount,
        'totalAmount', v_order_row.total_amount,
        'totalCost', v_order_row.total_cost,
        'createdByEmail', v_order_row.created_by_email,
        'operatorEmail', v_order_row.operator_email
      ),
      'updatedProducts', '[]'::jsonb
    );
  END IF;

  IF jsonb_array_length(p_patch->'items') = 0 THEN
    RAISE EXCEPTION 'DRPOS_ERR:ការបញ្ជាទិញត្រូវមានទំនិញយ៉ាងតិច 1 មុខ។';
  END IF;

  -- Lock all involved product IDs in sorted order and reconcile old vs new quantities
  FOR v_pid, v_old_qty, v_new_qty IN
    WITH old_q AS (
      SELECT elem->>'productId' AS pid,
             SUM(GREATEST(0, FLOOR(COALESCE((elem->>'quantity')::NUMERIC, 0))))::INTEGER AS qty
      FROM jsonb_array_elements(v_existing.items) AS elem
      GROUP BY elem->>'productId'
    ),
    new_q AS (
      SELECT elem->>'productId' AS pid,
             SUM(GREATEST(0, FLOOR(COALESCE((elem->>'quantity')::NUMERIC, 0))))::INTEGER AS qty
      FROM jsonb_array_elements(p_patch->'items') AS elem
      GROUP BY elem->>'productId'
    ),
    all_p AS (
      SELECT pid FROM old_q
      UNION
      SELECT pid FROM new_q
    )
    SELECT a.pid,
           COALESCE(o.qty, 0) AS old_qty,
           COALESCE(n.qty, 0) AS new_qty
    FROM all_p a
    LEFT JOIN old_q o ON o.pid = a.pid
    LEFT JOIN new_q n ON n.pid = a.pid
    ORDER BY a.pid ASC
  LOOP
    IF v_new_qty < 0 THEN
      RAISE EXCEPTION 'DRPOS_ERR:ចំនួនទំនិញត្រូវធំជាង 0។';
    END IF;

    SELECT * INTO v_prod
    FROM public.drpos_products
    WHERE owner_uid = p_owner_uid AND id = v_pid
    FOR UPDATE;

    IF FOUND THEN
      v_next_stock := v_prod.stock + v_old_qty;
      IF v_new_qty > 0 THEN
        IF v_next_stock <= 0 THEN
          RAISE EXCEPTION 'DRPOS_ERR:ទំនិញ "%" អស់ពីស្តុកហើយ! មិនអនុញ្ញាតឱ្យបញ្ជាទិញជាដាច់ខាត។', v_prod.name;
        END IF;
        IF v_next_stock < v_new_qty THEN
          RAISE EXCEPTION 'DRPOS_ERR:ស្តុក "%" មិនគ្រប់គ្រាន់ទេ (អាចប្រើបាន %)។', v_prod.name, v_next_stock;
        END IF;
      END IF;
      v_next_stock := GREATEST(0, v_next_stock - v_new_qty);

      IF v_next_stock <> v_prod.stock THEN
        UPDATE public.drpos_products
        SET stock = v_next_stock,
            updated_at = p_now_iso,
            server_updated_at = NOW()
        WHERE owner_uid = p_owner_uid AND id = v_prod.id
        RETURNING * INTO v_prod;

        v_updated_products := v_updated_products || jsonb_build_array(
          jsonb_build_object(
            'id', v_prod.id,
            'name', v_prod.name,
            'imageUrl', v_prod.image_url,
            'costPrice', v_prod.cost_price,
            'sellingPrice', v_prod.selling_price,
            'promotion', v_prod.promotion,
            'stock', v_prod.stock,
            'barcode', v_prod.barcode,
            'category', v_prod.category,
            'warehouse', v_prod.warehouse,
            'sortOrder', v_prod.sort_order,
            'updatedAt', v_prod.updated_at,
            'operatorEmail', NULLIF(v_prod.operator_email, '')
          )
        );
      END IF;
    END IF;
  END LOOP;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_patch->'items')
  LOOP
    v_pid := v_item->>'productId';
    v_new_qty := FLOOR(COALESCE((v_item->>'quantity')::NUMERIC, 1))::INTEGER;
    IF v_new_qty <= 0 THEN
      RAISE EXCEPTION 'DRPOS_ERR:ចំនួនទំនិញត្រូវធំជាង 0។';
    END IF;

    SELECT * INTO v_prod
    FROM public.drpos_products
    WHERE owner_uid = p_owner_uid AND id = v_pid;

    v_unit_price := ROUND(
      GREATEST(
        0,
        COALESCE(
          NULLIF(v_item->>'unitPrice', '')::NUMERIC,
          CASE WHEN FOUND THEN GREATEST(0, v_prod.selling_price - COALESCE(v_prod.promotion, 0)) ELSE 0 END
        )
      ),
      4
    );
    v_cost_price := GREATEST(
      0,
      COALESCE(
        NULLIF(v_item->>'costPrice', '')::NUMERIC,
        CASE WHEN FOUND THEN v_prod.cost_price ELSE 0 END
      )
    );

    v_subtotal := v_subtotal + (v_unit_price * v_new_qty);
    v_total_cost := v_total_cost + (v_cost_price * v_new_qty);

    v_final_items := v_final_items || jsonb_build_array(
      jsonb_strip_nulls(
        jsonb_build_object(
          'productId', v_pid,
          'productName', COALESCE(NULLIF(v_prod.name, ''), v_item->>'productName', v_pid),
          'quantity', v_new_qty,
          'unitPrice', v_unit_price,
          'catalogUnitPrice', CASE WHEN (v_item ? 'catalogUnitPrice') THEN (v_item->>'catalogUnitPrice')::NUMERIC ELSE NULL END,
          'costPrice', v_cost_price,
          'warehouse', COALESCE(NULLIF(v_prod.warehouse, ''), NULLIF(v_item->>'warehouse', ''), v_existing.warehouse)
        )
      )
    );
  END LOOP;

  v_subtotal := ROUND(v_subtotal, 4);
  v_total_cost := ROUND(v_total_cost, 4);
  v_discount_type := CASE WHEN COALESCE(p_patch->>'discountType', v_existing.discount_type) = 'percent' THEN 'percent' ELSE 'amount' END;
  v_discount_val := GREATEST(0, COALESCE(NULLIF(p_patch->>'discountValue', '')::NUMERIC, v_existing.discount_value, 0));

  IF v_discount_type = 'percent' THEN
    v_discount_val := LEAST(100, ROUND(v_discount_val, 2));
    v_discount_amt := LEAST(v_subtotal, ROUND(v_subtotal * (v_discount_val / 100.0), 4));
  ELSE
    v_discount_val := ROUND(v_discount_val, 4);
    v_discount_amt := LEAST(v_subtotal, v_discount_val);
  END IF;

  v_total_amount := GREATEST(0, ROUND(v_subtotal - v_discount_amt, 4));

  UPDATE public.drpos_orders
  SET date = COALESCE(p_patch->>'date', v_existing.date),
      time = COALESCE(p_patch->>'time', v_existing.time),
      customer_name = COALESCE(p_patch->>'customerName', v_existing.customer_name),
      customer_phone = COALESCE(p_patch->>'customerPhone', v_existing.customer_phone),
      customer_address = COALESCE(p_patch->>'customerAddress', v_existing.customer_address),
      store_name = COALESCE(p_patch->>'storeName', v_existing.store_name),
      group_name = COALESCE(p_patch->>'groupName', v_existing.group_name),
      staff_name = COALESCE(p_patch->>'staffName', v_existing.staff_name),
      staff_name_lower = LOWER(TRIM(COALESCE(p_patch->>'staffName', v_existing.staff_name))),
      payment_status = v_next_status,
      due_date = COALESCE(p_patch->>'dueDate', v_existing.due_date),
      note = COALESCE(p_patch->>'note', v_existing.note),
      items = v_final_items,
      subtotal_amount = v_subtotal,
      discount_type = v_discount_type,
      discount_value = v_discount_val,
      discount_amount = v_discount_amt,
      total_amount = v_total_amount,
      total_cost = v_total_cost,
      updated_at = p_now_iso,
      server_updated_at = NOW()
  WHERE owner_uid = p_owner_uid AND id = p_order_id
  RETURNING * INTO v_order_row;

  RETURN jsonb_build_object(
    'order', jsonb_build_object(
      'id', v_order_row.id,
      'orderNumber', v_order_row.order_number,
      'date', v_order_row.date,
      'time', v_order_row.time,
      'createdAt', v_order_row.created_at,
      'customerName', v_order_row.customer_name,
      'customerPhone', v_order_row.customer_phone,
      'customerAddress', v_order_row.customer_address,
      'storeName', v_order_row.store_name,
      'groupName', v_order_row.group_name,
      'staffName', v_order_row.staff_name,
      'warehouse', v_order_row.warehouse,
      'paymentStatus', v_order_row.payment_status,
      'dueDate', v_order_row.due_date,
      'note', v_order_row.note,
      'items', v_order_row.items,
      'subtotalAmount', v_order_row.subtotal_amount,
      'discountType', v_order_row.discount_type,
      'discountValue', v_order_row.discount_value,
      'discountAmount', v_order_row.discount_amount,
      'totalAmount', v_order_row.total_amount,
      'totalCost', v_order_row.total_cost,
      'createdByEmail', v_order_row.created_by_email,
      'operatorEmail', v_order_row.operator_email
    ),
    'updatedProducts', v_updated_products
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.delete_pos_order_atomic(
  p_owner_uid TEXT,
  p_order_id TEXT,
  p_now_iso TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_existing public.drpos_orders%ROWTYPE;
  v_req RECORD;
  v_prod public.drpos_products%ROWTYPE;
  v_updated_products JSONB := '[]'::jsonb;
BEGIN
  SELECT * INTO v_existing
  FROM public.drpos_orders
  WHERE owner_uid = p_owner_uid AND id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('deleted', false, 'updatedProducts', '[]'::jsonb);
  END IF;

  FOR v_req IN
    SELECT elem->>'productId' AS pid,
           SUM(GREATEST(0, FLOOR(COALESCE((elem->>'quantity')::NUMERIC, 0))))::INTEGER AS qty
    FROM jsonb_array_elements(v_existing.items) AS elem
    GROUP BY elem->>'productId'
    ORDER BY elem->>'productId' ASC
  LOOP
    IF v_req.pid IS NULL OR v_req.pid = '' OR v_req.qty <= 0 THEN
      CONTINUE;
    END IF;
    SELECT * INTO v_prod
    FROM public.drpos_products
    WHERE owner_uid = p_owner_uid AND id = v_req.pid
    FOR UPDATE;

    IF FOUND THEN
      UPDATE public.drpos_products
      SET stock = v_prod.stock + v_req.qty,
          updated_at = p_now_iso,
          server_updated_at = NOW()
      WHERE owner_uid = p_owner_uid AND id = v_prod.id
      RETURNING * INTO v_prod;

      v_updated_products := v_updated_products || jsonb_build_array(
        jsonb_build_object(
          'id', v_prod.id,
          'name', v_prod.name,
          'imageUrl', v_prod.image_url,
          'costPrice', v_prod.cost_price,
          'sellingPrice', v_prod.selling_price,
          'promotion', v_prod.promotion,
          'stock', v_prod.stock,
          'barcode', v_prod.barcode,
          'category', v_prod.category,
          'warehouse', v_prod.warehouse,
          'sortOrder', v_prod.sort_order,
          'updatedAt', v_prod.updated_at,
          'operatorEmail', NULLIF(v_prod.operator_email, '')
        )
      );
    END IF;
  END LOOP;

  DELETE FROM public.drpos_orders
  WHERE owner_uid = p_owner_uid AND id = p_order_id;

  INSERT INTO public.drpos_tombstones (owner_uid, kind, doc_id, deleted_at, expires_at)
  VALUES (p_owner_uid, 'order', p_order_id, NOW(), NOW() + INTERVAL '7 days')
  ON CONFLICT (owner_uid, kind, doc_id)
  DO UPDATE SET deleted_at = NOW(), expires_at = NOW() + INTERVAL '7 days';

  RETURN jsonb_build_object('deleted', true, 'updatedProducts', v_updated_products);
END;
$$;

CREATE OR REPLACE FUNCTION public.adjust_product_stock_atomic(
  p_owner_uid TEXT,
  p_product_id TEXT,
  p_added_qty INTEGER,
  p_log_id TEXT,
  p_date_label TEXT,
  p_now_iso TEXT,
  p_operator_email TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_prod public.drpos_products%ROWTYPE;
  v_prev_stock INTEGER;
  v_new_stock INTEGER;
  v_op_email TEXT;
BEGIN
  IF p_added_qty IS NULL OR p_added_qty <= 0 THEN
    RAISE EXCEPTION 'DRPOS_ERR:សូមជ្រើសរើសទំនិញ និងចំនួនស្តុកបន្ថែមអោយបានត្រឹមត្រូវ។';
  END IF;

  SELECT * INTO v_prod
  FROM public.drpos_products
  WHERE owner_uid = p_owner_uid AND id = p_product_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'DRPOS_ERR:រកមិនឃើញទំនិញនេះទេ។';
  END IF;

  v_prev_stock := v_prod.stock;
  v_new_stock := v_prev_stock + p_added_qty;
  v_op_email := COALESCE(NULLIF(LOWER(TRIM(p_operator_email)), ''), v_prod.operator_email, '');

  UPDATE public.drpos_products
  SET stock = v_new_stock,
      updated_at = p_now_iso,
      server_updated_at = NOW()
  WHERE owner_uid = p_owner_uid AND id = p_product_id
  RETURNING * INTO v_prod;

  INSERT INTO public.drpos_stock_logs (
    owner_uid, id, product_id, product_name,
    added_quantity, previous_stock, new_stock,
    warehouse, date, created_at, operator_email, server_updated_at
  )
  VALUES (
    p_owner_uid, p_log_id, v_prod.id, v_prod.name,
    p_added_qty, v_prev_stock, v_new_stock,
    v_prod.warehouse, p_date_label, p_now_iso, v_op_email, NOW()
  );

  RETURN jsonb_build_object(
    'product', jsonb_build_object(
      'id', v_prod.id,
      'name', v_prod.name,
      'imageUrl', v_prod.image_url,
      'costPrice', v_prod.cost_price,
      'sellingPrice', v_prod.selling_price,
      'promotion', v_prod.promotion,
      'stock', v_prod.stock,
      'barcode', v_prod.barcode,
      'category', v_prod.category,
      'warehouse', v_prod.warehouse,
      'sortOrder', v_prod.sort_order,
      'updatedAt', v_prod.updated_at,
      'operatorEmail', NULLIF(v_prod.operator_email, '')
    ),
    'stockLog', jsonb_build_object(
      'id', p_log_id,
      'productId', v_prod.id,
      'productName', v_prod.name,
      'addedQuantity', p_added_qty,
      'previousStock', v_prev_stock,
      'newStock', v_new_stock,
      'warehouse', v_prod.warehouse,
      'date', p_date_label,
      'createdAt', p_now_iso,
      'operatorEmail', NULLIF(v_op_email, '')
    )
  );
END;
$$;

REVOKE ALL ON FUNCTION public.create_pos_order_atomic(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, TEXT, NUMERIC, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_pos_order_atomic(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, TEXT, NUMERIC, TEXT, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.update_pos_order_atomic(TEXT, TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_pos_order_atomic(TEXT, TEXT, TEXT, JSONB) TO service_role;

REVOKE ALL ON FUNCTION public.delete_pos_order_atomic(TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_pos_order_atomic(TEXT, TEXT, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.adjust_product_stock_atomic(TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.adjust_product_stock_atomic(TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT, TEXT) TO service_role;

-- 11. Developer Vault / System Config (Sub-Admin registry, license validity, OTPs)
CREATE TABLE IF NOT EXISTS public.drpos_system_config (
  id TEXT PRIMARY KEY,
  state JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TEXT NOT NULL DEFAULT '',
  server_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.drpos_system_config ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.drpos_system_config FROM PUBLIC, anon, authenticated;
GRANT ALL PRIVILEGES ON TABLE public.drpos_system_config TO service_role;

