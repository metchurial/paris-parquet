-- Target-order mart (PostgreSQL): open orders, customers and products, New SQL, Run.
-- target = last week's paid/pending orders of registered customers, each with its own look-back dates;
-- att_* CTEs attach one subject each, keyed by order_id; the final SELECT joins them all onto target.

WITH

params_bounds AS (
  SELECT
    CAST(MIN(ordered_at) AS date) AS data_first_day,
    CAST(MAX(ordered_at) AS date) AS data_last_day
  FROM orders
),

params AS (
  SELECT
    b.data_first_day,
    b.data_last_day,
    b.data_last_day + 1                          AS as_of,
    -- the target window: the seven days up to and including the last one
    b.data_last_day - 6                          AS target_start,
    b.data_last_day                              AS target_end,
    -- a date minus an interval is a timestamp; the month is clamped to its last day, as add_months does
    CAST(b.data_last_day - 6 - INTERVAL '3 months' AS date) AS hist_start,
    b.data_last_day - 13                         AS prior_week_start,
    CAST(b.data_last_day - 6 - INTERVAL '1 month' AS date)  AS prior_month_start
  FROM params_bounds b
),

target AS (
  SELECT
    o.order_id,
    o.customer_id,
    o.product_id,
    o.quantity,
    o.amount,
    o.status,
    o.note,
    o.ordered_at,
    CAST(o.ordered_at AS date)                                         AS target_date,
    -- 1 = Sunday ... 7 = Saturday
    CAST(EXTRACT(DOW FROM o.ordered_at) AS integer) + 1                AS target_dow,
    CAST(EXTRACT(HOUR FROM o.ordered_at) AS integer)                   AS target_hour,
    CAST(o.ordered_at AS date) - pr.target_start + 1                   AS day_in_window,
    CAST(o.ordered_at AS date) - 7                                     AS lb_1w_start,
    CAST(o.ordered_at AS date) - 14                                    AS lb_2w_start,
    CAST(CAST(o.ordered_at AS date) - INTERVAL '1 month' AS date)      AS lb_1m_start,
    CAST(CAST(o.ordered_at AS date) - INTERVAL '3 months' AS date)     AS lb_3m_start,
    CAST(o.ordered_at AS date) - 7                                     AS same_dow_last_wk
  FROM orders o
  INNER JOIN customers c
    ON c.customer_id = o.customer_id
  CROSS JOIN params pr
  WHERE CAST(o.ordered_at AS date) BETWEEN pr.target_start AND pr.target_end
    AND o.status IN ('paid', 'pending')
),

hist AS (
  SELECT
    o.order_id,
    o.customer_id,
    o.product_id,
    p.category,
    o.quantity,
    o.amount,
    p.unit_price,
    o.status,
    o.ordered_at,
    CAST(o.ordered_at AS date) AS order_date,
    CASE WHEN o.status = 'refunded' THEN 1 ELSE 0 END AS is_refund,
    CASE WHEN o.status = 'refunded' THEN 0 ELSE o.amount END AS net_amount
  FROM orders o
  INNER JOIN products p
    ON p.product_id = o.product_id
  CROSS JOIN params pr
  WHERE CAST(o.ordered_at AS date) >= pr.hist_start
    AND CAST(o.ordered_at AS date) <= pr.target_end
    AND o.customer_id <> 9999
),

cust_base AS (
  SELECT
    c.customer_id,
    c.name,
    c.city,
    c.country,
    c.tier,
    c.signup_date,
    c.newsletter
  FROM customers c
),

cust_decorated AS (
  SELECT
    cb.*,
    CASE
      WHEN cb.country IN ('FR', 'DE', 'ES', 'PT', 'IT', 'NL') THEN 'Europe'
      WHEN cb.country IN ('KR', 'JP')                         THEN 'Asia'
      WHEN cb.country IN ('US', 'CA')                         THEN 'Americas'
      ELSE 'Other'
    END AS market,
    CASE cb.tier
      WHEN 'pro'  THEN 3
      WHEN 'plus' THEN 2
      ELSE 1
    END AS tier_rank,
    CAST(EXTRACT(YEAR FROM cb.signup_date) AS integer) || '-Q' || CAST(EXTRACT(QUARTER FROM cb.signup_date) AS integer) AS signup_cohort,
    CASE
      WHEN cb.newsletter IS NULL THEN 'unknown'
      WHEN cb.newsletter         THEN 'subscribed'
      ELSE 'opted out'
    END AS newsletter_status
  FROM cust_base cb
),

att_customer AS (
  SELECT
    t.order_id,
    cd.name AS customer_name,
    cd.city,
    cd.country,
    cd.market,
    cd.tier,
    cd.tier_rank,
    cd.signup_date,
    cd.signup_cohort,
    t.target_date - cd.signup_date AS tenure_days,
    -- the sample's signup dates run past its orders; flag the ones that do
    CASE WHEN cd.signup_date > t.target_date THEN 1 ELSE 0 END AS signed_up_after,
    cd.newsletter_status
  FROM target t
  INNER JOIN cust_decorated cd
    ON cd.customer_id = t.customer_id
),

prod_history AS (
  SELECT
    t.order_id,
    SUM(CASE WHEN h.order_date >= t.lb_1w_start THEN 1 ELSE 0 END) AS product_orders_1w,
    COUNT(h.order_id)                                              AS product_orders_3m
  FROM target t
  LEFT JOIN hist h
    ON h.product_id = t.product_id
   AND h.order_date >= t.lb_3m_start
   AND h.ordered_at < t.ordered_at
  GROUP BY t.order_id
),

-- the product's place in its category over the whole look-back reach
prod_totals AS (
  SELECT
    h.product_id,
    h.category,
    COUNT(*) AS orders_in_reach
  FROM hist h
  GROUP BY h.product_id, h.category
),

prod_ranked AS (
  SELECT
    pt.product_id,
    pt.category,
    pt.orders_in_reach,
    RANK() OVER (PARTITION BY pt.category ORDER BY pt.orders_in_reach DESC) AS product_rank_in_cat
  FROM prod_totals pt
),

prod_cat_history AS (
  SELECT
    t.order_id,
    COUNT(h.order_id) AS category_orders_3m
  FROM target t
  INNER JOIN products p
    ON p.product_id = t.product_id
  LEFT JOIN hist h
    ON h.category = p.category
   AND h.order_date >= t.lb_3m_start
   AND h.ordered_at < t.ordered_at
  GROUP BY t.order_id
),

att_product AS (
  SELECT
    t.order_id,
    p.product_name,
    p.category,
    p.unit_price,
    CASE WHEN p.in_stock THEN 1 ELSE 0 END AS in_stock,
    p.unit_price * t.quantity              AS list_amount,
    t.amount - p.unit_price * t.quantity   AS price_drift,
    ph.product_orders_1w,
    ph.product_orders_3m,
    pr.product_rank_in_cat,
    ch.category_orders_3m
  FROM target t
  INNER JOIN products p
    ON p.product_id = t.product_id
  LEFT JOIN prod_history ph
    ON ph.order_id = t.order_id
  LEFT JOIN prod_ranked pr
    ON pr.product_id = t.product_id
  LEFT JOIN prod_cat_history ch
    ON ch.order_id = t.order_id
),

wk_rows AS (
  SELECT
    t.order_id,
    h.order_id AS hist_order_id,
    h.order_date,
    h.amount,
    h.net_amount,
    h.is_refund,
    CASE WHEN h.order_date = t.same_dow_last_wk THEN 1 ELSE 0 END AS on_same_dow
  FROM target t
  INNER JOIN hist h
    ON h.customer_id = t.customer_id
   AND h.order_date >= t.lb_1w_start
   AND h.ordered_at < t.ordered_at
),

wk_agg AS (
  SELECT
    wr.order_id,
    COUNT(*)                      AS orders_1w,
    SUM(wr.is_refund)             AS refunds_1w,
    SUM(wr.amount)                AS gross_1w,
    SUM(wr.net_amount)            AS net_1w,
    COUNT(DISTINCT wr.order_date) AS active_days_1w,
    SUM(wr.on_same_dow)           AS same_dow_orders
  FROM wk_rows wr
  GROUP BY wr.order_id
),

-- the week before that: lb_2w_start up to lb_1w_start, for week-on-week
wk_prev_agg AS (
  SELECT
    t.order_id,
    COUNT(*)          AS orders_prev_1w,
    SUM(h.net_amount) AS net_prev_1w
  FROM target t
  INNER JOIN hist h
    ON h.customer_id = t.customer_id
   AND h.order_date >= t.lb_2w_start
   AND h.order_date < t.lb_1w_start
  GROUP BY t.order_id
),

att_hist_1w AS (
  SELECT
    t.order_id,
    COALESCE(wa.orders_1w, 0)       AS orders_1w,
    COALESCE(wa.refunds_1w, 0)      AS refunds_1w,
    COALESCE(wa.gross_1w, 0)        AS gross_1w,
    COALESCE(wa.net_1w, 0)          AS net_1w,
    COALESCE(wa.active_days_1w, 0)  AS active_days_1w,
    COALESCE(wa.same_dow_orders, 0) AS same_dow_orders,
    COALESCE(pw.orders_prev_1w, 0)  AS orders_prev_1w,
    COALESCE(pw.net_prev_1w, 0)     AS net_prev_1w
  FROM target t
  LEFT JOIN wk_agg wa
    ON wa.order_id = t.order_id
  LEFT JOIN wk_prev_agg pw
    ON pw.order_id = t.order_id
),

mo_rows AS (
  SELECT
    t.order_id,
    h.product_id,
    h.category,
    h.amount,
    h.net_amount,
    h.is_refund,
    CASE WHEN EXTRACT(DOW FROM h.ordered_at) IN (0, 6) THEN 1 ELSE 0 END AS is_weekend
  FROM target t
  INNER JOIN hist h
    ON h.customer_id = t.customer_id
   AND h.order_date >= t.lb_1m_start
   AND h.ordered_at < t.ordered_at
),

mo_agg AS (
  SELECT
    mr.order_id,
    COUNT(*)                      AS orders_1m,
    SUM(mr.is_refund)             AS refunds_1m,
    SUM(mr.net_amount)            AS net_1m,
    AVG(mr.amount)                AS avg_amount_1m,
    MAX(mr.amount)                AS max_amount_1m,
    COUNT(DISTINCT mr.product_id) AS products_1m,
    COUNT(DISTINCT mr.category)   AS categories_1m,
    SUM(mr.is_weekend)            AS weekend_orders_1m
  FROM mo_rows mr
  GROUP BY mr.order_id
),

att_hist_1m AS (
  SELECT
    t.order_id,
    COALESCE(ma.orders_1m, 0)     AS orders_1m,
    COALESCE(ma.refunds_1m, 0)    AS refunds_1m,
    COALESCE(ma.net_1m, 0)        AS net_1m,
    ROUND(ma.avg_amount_1m, 2)    AS avg_amount_1m,
    ma.max_amount_1m,
    COALESCE(ma.products_1m, 0)   AS products_1m,
    COALESCE(ma.categories_1m, 0) AS categories_1m,
    CASE
      WHEN ma.orders_1m IS NULL THEN NULL
      ELSE ROUND(CAST(ma.weekend_orders_1m AS numeric) / ma.orders_1m, 2)
    END AS weekend_share_1m
  FROM target t
  LEFT JOIN mo_agg ma
    ON ma.order_id = t.order_id
),

q_coverage AS (
  SELECT
    t.order_id,
    t.target_date - GREATEST(t.lb_3m_start, pr.data_first_day) AS hist_3m_days
  FROM target t
  CROSS JOIN params pr
),

q_agg AS (
  SELECT
    t.order_id,
    COUNT(*)          AS orders_3m,
    SUM(h.is_refund)  AS refunds_3m,
    SUM(h.amount)     AS gross_3m,
    SUM(h.net_amount) AS net_3m,
    MIN(h.ordered_at) AS first_order_3m,
    MAX(h.ordered_at) AS last_order_3m,
    SUM(h.quantity)   AS units_3m
  FROM target t
  INNER JOIN hist h
    ON h.customer_id = t.customer_id
   AND h.order_date >= t.lb_3m_start
   AND h.ordered_at < t.ordered_at
  GROUP BY t.order_id
),

att_hist_3m AS (
  SELECT
    t.order_id,
    cv.hist_3m_days,
    COALESCE(qa.orders_3m, 0)  AS orders_3m,
    COALESCE(qa.refunds_3m, 0) AS refunds_3m,
    COALESCE(qa.gross_3m, 0)   AS gross_3m,
    COALESCE(qa.net_3m, 0)     AS net_3m,
    qa.first_order_3m,
    qa.last_order_3m,
    CASE
      WHEN cv.hist_3m_days <= 0 THEN NULL
      ELSE ROUND(CAST(COALESCE(qa.orders_3m, 0) * 7 AS numeric) / cv.hist_3m_days, 2)
    END AS orders_per_week_3m,
    COALESCE(qa.units_3m, 0)   AS units_3m
  FROM target t
  INNER JOIN q_coverage cv
    ON cv.order_id = t.order_id
  LEFT JOIN q_agg qa
    ON qa.order_id = t.order_id
),

prev_earlier AS (
  SELECT
    t.order_id,
    h.order_id   AS prev_order_id,
    h.ordered_at AS prev_ordered_at,
    h.product_id AS prev_product_id,
    h.category   AS prev_category,
    h.status     AS prev_status,
    h.amount     AS prev_amount,
    ROW_NUMBER() OVER (PARTITION BY t.order_id ORDER BY h.ordered_at DESC, h.order_id DESC) AS rn
  FROM target t
  INNER JOIN hist h
    ON h.customer_id = t.customer_id
   AND h.order_date >= t.lb_3m_start
   AND h.ordered_at < t.ordered_at
),

prev_latest AS (
  SELECT e.*
  FROM prev_earlier e
  WHERE e.rn = 1
),

-- the target's own place among the customer's targets this week
prev_target_seq AS (
  SELECT
    t.order_id,
    ROW_NUMBER() OVER (PARTITION BY t.customer_id ORDER BY t.ordered_at, t.order_id) AS target_seq_in_week
  FROM target t
),

att_prev_order AS (
  SELECT
    t.order_id,
    lt.prev_order_id,
    lt.prev_ordered_at,
    lt.prev_product_id,
    lt.prev_status,
    lt.prev_amount,
    -- whole hours, truncated: an integer division of the seconds between them
    CAST(CAST(EXTRACT(EPOCH FROM t.ordered_at - lt.prev_ordered_at) AS bigint) / 3600 AS integer) AS hours_since_prev,
    CAST(t.ordered_at AS date) - CAST(lt.prev_ordered_at AS date)      AS days_since_prev,
    CASE WHEN lt.prev_product_id = t.product_id THEN 1 ELSE 0 END      AS is_repeat_product,
    CASE WHEN lt.prev_category = p.category THEN 1 ELSE 0 END          AS is_repeat_category,
    ts.target_seq_in_week
  FROM target t
  INNER JOIN products p
    ON p.product_id = t.product_id
  INNER JOIN prev_target_seq ts
    ON ts.order_id = t.order_id
  LEFT JOIN prev_latest lt
    ON lt.order_id = t.order_id
),

cat_by AS (
  SELECT
    t.order_id,
    h.category,
    COUNT(*)          AS cat_orders,
    MAX(h.ordered_at) AS cat_last
  FROM target t
  INNER JOIN hist h
    ON h.customer_id = t.customer_id
   AND h.order_date >= t.lb_3m_start
   AND h.ordered_at < t.ordered_at
   AND h.is_refund = 0
  GROUP BY t.order_id, h.category
),

cat_ranked AS (
  SELECT
    bc.*,
    ROW_NUMBER() OVER (PARTITION BY bc.order_id ORDER BY bc.cat_orders DESC, bc.cat_last DESC, bc.category) AS rn,
    SUM(bc.cat_orders) OVER (PARTITION BY bc.order_id) AS all_orders
  FROM cat_by bc
),

cat_top AS (
  SELECT cr.order_id, cr.category, cr.cat_orders
  FROM cat_ranked cr
  WHERE cr.rn = 1
),

cat_target AS (
  SELECT
    t.order_id,
    cr.cat_orders,
    cr.all_orders
  FROM target t
  INNER JOIN products p
    ON p.product_id = t.product_id
  LEFT JOIN cat_ranked cr
    ON cr.order_id = t.order_id
   AND cr.category = p.category
),

-- has the customer bought this exact product before, in reach
cat_product_seen AS (
  SELECT
    t.order_id,
    COUNT(h.order_id) AS times_bought
  FROM target t
  LEFT JOIN hist h
    ON h.customer_id = t.customer_id
   AND h.product_id = t.product_id
   AND h.order_date >= t.lb_3m_start
   AND h.ordered_at < t.ordered_at
  GROUP BY t.order_id
),

att_category AS (
  SELECT
    t.order_id,
    tc.category                  AS top_category_3m,
    tc.cat_orders                AS top_category_orders,
    COALESCE(tg.cat_orders, 0)   AS target_cat_orders_3m,
    CASE
      WHEN tg.all_orders IS NULL THEN NULL
      ELSE ROUND(CAST(COALESCE(tg.cat_orders, 0) AS numeric) / tg.all_orders, 2)
    END                          AS target_cat_share_3m,
    CASE WHEN tc.category = p.category THEN 1 ELSE 0 END AS is_top_category,
    CASE WHEN tg.cat_orders IS NULL THEN 1 ELSE 0 END    AS is_new_category,
    CASE WHEN ps.times_bought = 0 THEN 1 ELSE 0 END      AS is_new_product
  FROM target t
  INNER JOIN products p
    ON p.product_id = t.product_id
  LEFT JOIN cat_top tc
    ON tc.order_id = t.order_id
  LEFT JOIN cat_target tg
    ON tg.order_id = t.order_id
  LEFT JOIN cat_product_seen ps
    ON ps.order_id = t.order_id
),

rf_own AS (
  SELECT
    t.order_id,
    COUNT(h.order_id) AS n,
    SUM(h.is_refund)  AS refunds,
    MAX(CASE WHEN h.is_refund = 1 THEN h.ordered_at END) AS last_refund_at
  FROM target t
  LEFT JOIN hist h
    ON h.customer_id = t.customer_id
   AND h.order_date >= t.lb_3m_start
   AND h.ordered_at < t.ordered_at
  GROUP BY t.order_id
),

-- the country's rate, over the same window, everyone in it
rf_hist_country AS (
  SELECT
    h.*,
    c.country
  FROM hist h
  INNER JOIN customers c
    ON c.customer_id = h.customer_id
),

rf_country AS (
  SELECT
    t.order_id,
    COUNT(hc.order_id) AS n,
    SUM(hc.is_refund)  AS refunds
  FROM target t
  INNER JOIN customers c
    ON c.customer_id = t.customer_id
  LEFT JOIN rf_hist_country hc
    ON hc.country = c.country
   AND hc.order_date >= t.lb_3m_start
   AND hc.ordered_at < t.ordered_at
  GROUP BY t.order_id
),

rf_product AS (
  SELECT
    h.product_id,
    ROUND(CAST(SUM(h.is_refund) AS numeric) / COUNT(*), 2) AS product_refund_rate
  FROM hist h
  GROUP BY h.product_id
),

rf_rates AS (
  SELECT
    t.order_id,
    CASE WHEN own.n = 0 THEN NULL ELSE ROUND(CAST(own.refunds AS numeric) / own.n, 2) END AS refund_rate_3m,
    CASE WHEN cr.n = 0 THEN NULL ELSE ROUND(CAST(cr.refunds AS numeric) / cr.n, 2) END   AS country_refund_rate_3m,
    pr.product_refund_rate,
    own.last_refund_at,
    CASE
      WHEN own.last_refund_at IS NULL THEN NULL
      ELSE CAST(t.ordered_at AS date) - CAST(own.last_refund_at AS date)
    END AS days_since_refund
  FROM target t
  INNER JOIN rf_own own
    ON own.order_id = t.order_id
  INNER JOIN rf_country cr
    ON cr.order_id = t.order_id
  LEFT JOIN rf_product pr
    ON pr.product_id = t.product_id
),

att_refund AS (
  SELECT
    r.order_id,
    r.refund_rate_3m,
    r.country_refund_rate_3m,
    ROUND(r.refund_rate_3m - r.country_refund_rate_3m, 2) AS refund_rate_vs_country,
    r.product_refund_rate,
    r.last_refund_at,
    r.days_since_refund,
    CASE
      WHEN r.refund_rate_3m IS NULL                          THEN 'unknown'
      WHEN r.refund_rate_3m >= 0.5                           THEN 'high'
      WHEN r.refund_rate_3m > r.country_refund_rate_3m + 0.1 THEN 'raised'
      WHEN r.days_since_refund IS NOT NULL
       AND r.days_since_refund <= 7                          THEN 'raised'
      ELSE 'low'
    END AS refund_risk
  FROM rf_rates r
),

peer_hist AS (
  SELECT
    h.order_id,
    h.amount,
    h.ordered_at,
    h.order_date,
    h.is_refund,
    c.country,
    c.tier
  FROM hist h
  INNER JOIN customers c
    ON c.customer_id = h.customer_id
),

peer_target AS (
  SELECT
    t.order_id,
    t.amount,
    t.ordered_at,
    t.target_date,
    t.lb_1m_start,
    c.country,
    c.tier
  FROM target t
  INNER JOIN customers c
    ON c.customer_id = t.customer_id
),

peer_month AS (
  SELECT
    tp.order_id,
    AVG(hp.amount) AS peer_avg_amount_1m
  FROM peer_target tp
  LEFT JOIN peer_hist hp
    ON hp.country = tp.country
   AND hp.tier = tp.tier
   AND hp.order_date >= tp.lb_1m_start
   AND hp.ordered_at < tp.ordered_at
   AND hp.is_refund = 0
  GROUP BY tp.order_id
),

-- the peer group's order counts by window, from params
peer_windows AS (
  SELECT
    hp.country,
    hp.tier,
    SUM(CASE WHEN hp.order_date >= pr.target_start THEN 1 ELSE 0 END) AS peer_orders_target_wk,
    SUM(CASE WHEN hp.order_date >= pr.prior_week_start
              AND hp.order_date < pr.target_start THEN 1 ELSE 0 END) AS peer_orders_prior_wk,
    SUM(CASE WHEN hp.order_date >= pr.prior_month_start
              AND hp.order_date < pr.target_start THEN 1 ELSE 0 END) AS peer_orders_prior_mo
  FROM peer_hist hp
  CROSS JOIN params pr
  GROUP BY hp.country, hp.tier
),

peer_pctile AS (
  SELECT
    t.order_id,
    ROUND(CAST(PERCENT_RANK() OVER (ORDER BY t.amount) AS numeric), 2) AS amount_pctile_in_week
  FROM target t
),

att_peer AS (
  SELECT
    tp.order_id,
    ROUND(pm.peer_avg_amount_1m, 2) AS peer_avg_amount_1m,
    CASE
      WHEN pm.peer_avg_amount_1m IS NULL OR pm.peer_avg_amount_1m = 0 THEN NULL
      ELSE ROUND(tp.amount / pm.peer_avg_amount_1m, 2)
    END AS amount_vs_peer,
    wp.amount_pctile_in_week,
    pw.peer_orders_target_wk,
    pw.peer_orders_prior_wk,
    CASE
      WHEN pw.peer_orders_prior_wk = 0 THEN NULL
      ELSE ROUND(CAST(pw.peer_orders_target_wk - pw.peer_orders_prior_wk AS numeric) / pw.peer_orders_prior_wk, 2)
    END AS peer_wow_change,
    pw.peer_orders_prior_mo
  FROM peer_target tp
  LEFT JOIN peer_month pm
    ON pm.order_id = tp.order_id
  LEFT JOIN peer_windows pw
    ON pw.country = tp.country
   AND pw.tier = tp.tier
  LEFT JOIN peer_pctile wp
    ON wp.order_id = tp.order_id
),

mart_joined AS (
  SELECT
    t.order_id,
    t.customer_id,
    t.product_id,
    t.ordered_at,
    t.target_date,
    t.day_in_window,
    t.target_dow,
    t.target_hour,
    t.status,
    t.quantity,
    t.amount,
    t.note,
    t.lb_1w_start,
    t.lb_1m_start,
    t.lb_3m_start,

    ac.customer_name,
    ac.country,
    ac.market,
    ac.tier,
    ac.tier_rank,
    ac.signup_cohort,
    ac.tenure_days,
    ac.signed_up_after,
    ac.newsletter_status,

    ap.product_name,
    ap.category,
    ap.in_stock,
    ap.price_drift,
    ap.product_orders_1w,
    ap.product_orders_3m,
    ap.product_rank_in_cat,

    w1.orders_1w,
    w1.net_1w,
    w1.active_days_1w,
    w1.orders_prev_1w,
    w1.net_prev_1w,

    m1.orders_1m,
    m1.net_1m,
    m1.avg_amount_1m,
    m1.categories_1m,
    m1.weekend_share_1m,

    q3.hist_3m_days,
    q3.orders_3m,
    q3.refunds_3m,
    q3.net_3m,
    q3.orders_per_week_3m,

    po.prev_order_id,
    po.days_since_prev,
    po.hours_since_prev,
    po.is_repeat_product,
    po.target_seq_in_week,

    ca.top_category_3m,
    ca.target_cat_share_3m,
    ca.is_top_category,
    ca.is_new_category,
    ca.is_new_product,

    rf.refund_rate_3m,
    rf.country_refund_rate_3m,
    rf.refund_rate_vs_country,
    rf.refund_risk,

    pe.peer_avg_amount_1m,
    pe.amount_vs_peer,
    pe.amount_pctile_in_week,
    pe.peer_wow_change
  FROM target t
  LEFT JOIN att_customer ac   ON ac.order_id = t.order_id
  LEFT JOIN att_product ap    ON ap.order_id = t.order_id
  LEFT JOIN att_hist_1w w1    ON w1.order_id = t.order_id
  LEFT JOIN att_hist_1m m1    ON m1.order_id = t.order_id
  LEFT JOIN att_hist_3m q3    ON q3.order_id = t.order_id
  LEFT JOIN att_prev_order po ON po.order_id = t.order_id
  LEFT JOIN att_category ca   ON ca.order_id = t.order_id
  LEFT JOIN att_refund rf     ON rf.order_id = t.order_id
  LEFT JOIN att_peer pe       ON pe.order_id = t.order_id
),

mart_flagged AS (
  SELECT
    j.*,
    CASE WHEN j.orders_3m = 0 THEN 1 ELSE 0 END AS is_first_seen,
    CASE WHEN j.hours_since_prev IS NOT NULL AND j.hours_since_prev < 24 THEN 1 ELSE 0 END AS is_quick_repeat,
    CASE
      WHEN j.orders_1w > j.orders_prev_1w THEN 'up'
      WHEN j.orders_1w < j.orders_prev_1w THEN 'down'
      ELSE 'flat'
    END AS week_trend,
    CASE WHEN j.amount_vs_peer >= 1.5 THEN 1 ELSE 0 END AS is_large_for_peer,
    CASE WHEN j.is_new_category = 1 AND j.orders_3m >= 3 THEN 1 ELSE 0 END AS is_exploring
  FROM mart_joined j
),

mart_segmented AS (
  SELECT
    f.*,
    CASE
      WHEN f.is_first_seen = 1                                      THEN 'new'
      WHEN f.refund_risk = 'high'                                   THEN 'at risk: refunds'
      WHEN f.orders_1w >= 2 AND f.net_1w > f.net_prev_1w            THEN 'accelerating'
      WHEN f.orders_per_week_3m >= 2                                THEN 'regular'
      WHEN f.days_since_prev IS NOT NULL AND f.days_since_prev > 14 THEN 'returning'
      ELSE 'occasional'
    END AS segment
  FROM mart_flagged f
)

SELECT
  s.order_id,
  s.ordered_at,
  s.target_date,
  s.day_in_window,
  s.status,
  s.customer_id,
  s.customer_name,
  s.country,
  s.market,
  s.tier,
  s.signup_cohort,
  s.tenure_days,
  s.signed_up_after,
  s.newsletter_status,
  s.product_id,
  s.product_name,
  s.category,
  s.quantity,
  s.amount,
  s.price_drift,
  s.in_stock,
  s.product_orders_1w,
  s.product_orders_3m,
  s.product_rank_in_cat,
  s.lb_1w_start,
  s.orders_1w,
  s.net_1w,
  s.active_days_1w,
  s.orders_prev_1w,
  s.net_prev_1w,
  s.lb_1m_start,
  s.orders_1m,
  s.net_1m,
  s.avg_amount_1m,
  s.categories_1m,
  s.weekend_share_1m,
  s.lb_3m_start,
  s.hist_3m_days,
  s.orders_3m,
  s.refunds_3m,
  s.net_3m,
  s.orders_per_week_3m,
  s.prev_order_id,
  s.days_since_prev,
  s.hours_since_prev,
  s.is_repeat_product,
  s.target_seq_in_week,
  s.top_category_3m,
  s.target_cat_share_3m,
  s.is_top_category,
  s.is_new_category,
  s.is_new_product,
  s.refund_rate_3m,
  s.country_refund_rate_3m,
  s.refund_rate_vs_country,
  s.refund_risk,
  s.peer_avg_amount_1m,
  s.amount_vs_peer,
  s.amount_pctile_in_week,
  s.peer_wow_change,
  s.is_first_seen,
  s.is_quick_repeat,
  s.week_trend,
  s.is_large_for_peer,
  s.is_exploring,
  s.segment,
  s.note,
  s.target_dow,
  s.target_hour,
  s.tier_rank
FROM mart_segmented s
ORDER BY s.ordered_at, s.order_id;
