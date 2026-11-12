/*
  Customer health scorecard

  One row per registered customer, built from the three sample files:
  orders (the fact table), customers and products (the two lookups).

  The file covers six weeks, 2024-01-02 to 2024-02-11. Everything is
  measured "as of" the day after the last order, so recency and tenure
  are stable whatever day the script is run.

  What each row answers:
    - how much the customer is worth (gross, net of refunds, share of the
      whole shop, place on the Pareto curve)
    - how they buy (cadence between orders, momentum from the first three
      weeks to the last three, day part, weekend share, basket size)
    - what they buy (top category and product, category breadth, and the
      best-selling product in their favourite category they have not
      bought yet: the "next best offer")
    - how risky they are (refund rate against their peers, refunds on
      products that are refunded a lot anyway, pending money in flight)
    - an RFM segment and a 0-100 health score that folds it all together

  Written in PostgreSQL, the SQL box's language: open orders.parquet,
  customers.parquet and products.parquet, click New SQL, paste, Run.
  It is one statement: 51 CTEs, then the final SELECT. Money stays
  numeric all the way (rates and shares too), so ROUND rounds exact
  values, half away from zero.

  Guest orders (customer_id 9999, in no customer row) are kept out of the
  customer rows but used once, as the baseline a registered customer's
  basket is compared with.
*/

WITH

/* 1. The frame: dates every later CTE measures against */

params AS (
  SELECT
    CAST(MIN(ordered_at) AS date)      AS first_day,
    CAST(MAX(ordered_at) AS date)      AS last_day,
    CAST(MAX(ordered_at) AS date) + 1  AS as_of,
    CAST(MIN(ordered_at) AS date) + 21 AS midpoint,
    CAST(MAX(ordered_at) AS date) - CAST(MIN(ordered_at) AS date) + 1 AS days_covered
  FROM orders
),

/* 2. Order lines: every order with its product and time attributes */

order_lines AS (
  SELECT
    o.order_id,
    o.customer_id,
    o.product_id,
    p.product_name,
    p.category,
    p.in_stock,
    o.quantity,
    o.amount,
    p.unit_price,
    o.amount / NULLIF(o.quantity, 0) AS paid_unit_price,
    o.amount - p.unit_price * o.quantity AS price_drift,
    o.status,
    o.note,
    o.ordered_at,
    CAST(o.ordered_at AS date)                          AS order_date,
    /* the ISO week; the day of the week 1 = Sunday ... 7 = Saturday */
    CAST(EXTRACT(WEEK FROM o.ordered_at) AS integer)    AS order_week,
    CAST(EXTRACT(DOW FROM o.ordered_at) AS integer) + 1 AS order_dow,
    CAST(EXTRACT(HOUR FROM o.ordered_at) AS integer)    AS order_hour,
    CASE
      WHEN EXTRACT(DOW FROM o.ordered_at) IN (0, 6) THEN 1
      ELSE 0
    END AS is_weekend,
    CASE
      WHEN EXTRACT(HOUR FROM o.ordered_at) BETWEEN 6 AND 11  THEN 'morning'
      WHEN EXTRACT(HOUR FROM o.ordered_at) BETWEEN 12 AND 17 THEN 'afternoon'
      WHEN EXTRACT(HOUR FROM o.ordered_at) BETWEEN 18 AND 22 THEN 'evening'
      ELSE 'night'
    END AS day_part,
    CASE WHEN o.status = 'paid'     THEN o.amount ELSE 0 END AS paid_amount,
    CASE WHEN o.status = 'pending'  THEN o.amount ELSE 0 END AS pending_amount,
    CASE WHEN o.status = 'refunded' THEN o.amount ELSE 0 END AS refunded_amount,
    CASE WHEN o.status = 'refunded' THEN 1 ELSE 0 END        AS is_refund,
    CASE WHEN o.note IS NOT NULL THEN 1 ELSE 0 END           AS has_note,
    CASE WHEN o.customer_id = 9999 THEN 1 ELSE 0 END         AS is_guest
  FROM orders o
  LEFT JOIN products p
    ON p.product_id = o.product_id
),

/* the registered customers' lines only: the guest id is in no customer row */
member_lines AS (
  SELECT *
  FROM order_lines
  WHERE customer_id IN (SELECT customer_id FROM customers)
),

/* 3. A signed money ledger: paid in, refunds out, pending on hold */

ledger AS (
  SELECT customer_id, order_id, ordered_at, 'sale' AS entry, amount AS signed_amount
  FROM member_lines
  WHERE status IN ('paid', 'refunded')

  UNION ALL

  SELECT customer_id, order_id, ordered_at, 'refund' AS entry, -amount AS signed_amount
  FROM member_lines
  WHERE status = 'refunded'

  UNION ALL

  SELECT customer_id, order_id, ordered_at, 'hold' AS entry, 0.0 AS signed_amount
  FROM member_lines
  WHERE status = 'pending'
),

ledger_balance AS (
  SELECT
    customer_id,
    SUM(CASE WHEN entry = 'sale'   THEN signed_amount ELSE 0 END) AS booked,
    SUM(CASE WHEN entry = 'refund' THEN signed_amount ELSE 0 END) AS reversed,
    SUM(signed_amount)                                           AS balance,
    COUNT(CASE WHEN entry = 'hold' THEN 1 END)                   AS holds
  FROM ledger
  GROUP BY customer_id
),

/* 4. The customer dimension, with tenure and a market */

customer_dim AS (
  SELECT
    c.customer_id,
    c.name,
    c.city,
    c.country,
    CASE
      WHEN c.country IN ('FR', 'DE', 'ES', 'PT') THEN 'Europe'
      WHEN c.country = 'KR' THEN 'Asia'
      ELSE 'Other'
    END AS market,
    c.tier,
    CASE c.tier
      WHEN 'pro'  THEN 3
      WHEN 'plus' THEN 2
      ELSE 1
    END AS tier_rank,
    c.signup_date,
    CAST(EXTRACT(YEAR FROM c.signup_date) AS integer) || '-Q' || CAST(EXTRACT(QUARTER FROM c.signup_date) AS integer) AS signup_cohort,
    GREATEST(0, pr.as_of - c.signup_date) AS tenure_days,
    /* the sample's signup dates run past the order period, so some members ordered before signing up */
    CASE WHEN c.signup_date > pr.first_day THEN 1 ELSE 0 END AS signed_up_in_or_after_period,
    CASE
      WHEN c.newsletter IS NULL THEN 'unknown'
      WHEN c.newsletter THEN 'subscribed'
      ELSE 'opted out'
    END AS newsletter_status
  FROM customers c
  CROSS JOIN params pr
),

/* 5. Per-customer order totals */

customer_orders AS (
  SELECT
    customer_id,
    COUNT(*)                                   AS orders,
    SUM(CASE WHEN status = 'paid' THEN 1 ELSE 0 END)     AS paid_orders,
    SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END)  AS pending_orders,
    SUM(is_refund)                             AS refunded_orders,
    SUM(amount)                                AS gross_amount,
    SUM(paid_amount)                           AS net_amount,
    SUM(pending_amount)                        AS pending_amount,
    SUM(refunded_amount)                       AS refunded_amount,
    SUM(quantity)                              AS units,
    ROUND(AVG(amount), 2)                      AS avg_order_value,
    MAX(amount)                                AS largest_order,
    COUNT(DISTINCT product_id)                 AS distinct_products,
    COUNT(DISTINCT category)                   AS distinct_categories,
    COUNT(DISTINCT order_date)                 AS active_days,
    COUNT(DISTINCT order_week)                 AS active_weeks,
    SUM(has_note)                              AS orders_with_note,
    SUM(is_weekend)                            AS weekend_orders,
    MIN(ordered_at)                            AS first_order_at,
    MAX(ordered_at)                            AS last_order_at
  FROM member_lines
  GROUP BY customer_id
),

customer_rates AS (
  SELECT
    customer_id,
    ROUND(CAST(refunded_orders AS numeric) / orders, 3)  AS refund_rate,
    ROUND(refunded_amount / NULLIF(gross_amount, 0), 3)   AS refund_value_rate,
    ROUND(CAST(weekend_orders AS numeric) / orders, 3)   AS weekend_share,
    ROUND(CAST(orders_with_note AS numeric) / orders, 3) AS note_share,
    ROUND(CAST(units AS numeric) / orders, 2)            AS units_per_order
  FROM customer_orders
),

/* 6. Cadence: the gaps between one order and the next */

order_sequence AS (
  SELECT
    customer_id,
    order_id,
    ordered_at,
    ROW_NUMBER() OVER (PARTITION BY customer_id ORDER BY ordered_at, order_id) AS order_seq,
    LAG(ordered_at) OVER (PARTITION BY customer_id ORDER BY ordered_at, order_id) AS previous_at
  FROM member_lines
),

order_gaps AS (
  SELECT
    customer_id,
    order_seq,
    CAST(ordered_at AS date) - CAST(previous_at AS date) AS gap_days
  FROM order_sequence
  WHERE previous_at IS NOT NULL
),

customer_cadence AS (
  SELECT
    customer_id,
    COUNT(*)                              AS gaps,
    ROUND(AVG(gap_days), 1)               AS avg_gap_days,
    MAX(gap_days)                         AS longest_gap_days,
    ROUND(STDDEV(gap_days), 1)            AS gap_stddev,
    SUM(CASE WHEN gap_days = 0 THEN 1 ELSE 0 END) AS same_day_repeats
  FROM order_gaps
  GROUP BY customer_id
),

/* 7. Momentum: first three weeks against the last three */

customer_halves AS (
  SELECT
    m.customer_id,
    SUM(CASE WHEN m.order_date <  pr.midpoint THEN m.paid_amount ELSE 0 END) AS early_net,
    SUM(CASE WHEN m.order_date >= pr.midpoint THEN m.paid_amount ELSE 0 END) AS late_net,
    SUM(CASE WHEN m.order_date <  pr.midpoint THEN 1 ELSE 0 END) AS early_orders,
    SUM(CASE WHEN m.order_date >= pr.midpoint THEN 1 ELSE 0 END) AS late_orders
  FROM member_lines m
  CROSS JOIN params pr
  GROUP BY m.customer_id
),

customer_momentum AS (
  SELECT
    customer_id,
    early_net,
    late_net,
    early_orders,
    late_orders,
    ROUND(late_net - early_net, 2) AS net_change,
    CASE
      WHEN early_net = 0 AND late_net = 0 THEN 'dormant'
      WHEN early_net = 0 THEN 'new spend'
      WHEN late_net = 0 THEN 'stopped'
      WHEN late_net >= early_net * 1.25 THEN 'growing'
      WHEN late_net <= early_net * 0.75 THEN 'declining'
      ELSE 'steady'
    END AS momentum
  FROM customer_halves
),

/* weekly net spend, with a three-week moving average, for the trend tail */
customer_weekly AS (
  SELECT
    customer_id,
    order_week,
    SUM(paid_amount) AS week_net,
    COUNT(*) AS week_orders
  FROM member_lines
  GROUP BY customer_id, order_week
),

customer_weekly_trend AS (
  SELECT
    customer_id,
    order_week,
    week_net,
    ROUND(AVG(week_net) OVER (
      PARTITION BY customer_id
      ORDER BY order_week
      ROWS BETWEEN 2 PRECEDING AND CURRENT ROW
    ), 2) AS moving_avg_3w,
    ROW_NUMBER() OVER (PARTITION BY customer_id ORDER BY order_week DESC) AS weeks_back
  FROM customer_weekly
),

latest_trend AS (
  SELECT
    customer_id,
    order_week   AS latest_week,
    moving_avg_3w AS latest_moving_avg
  FROM customer_weekly_trend
  WHERE weeks_back = 1
),

best_week AS (
  SELECT customer_id, order_week AS best_week, week_net AS best_week_net
  FROM (
    SELECT
      customer_id,
      order_week,
      week_net,
      ROW_NUMBER() OVER (PARTITION BY customer_id ORDER BY week_net DESC, order_week) AS rn
    FROM customer_weekly
  ) ranked_weeks
  WHERE rn = 1
),

/* 8. What they buy: category mix and favourites */

customer_category AS (
  SELECT
    customer_id,
    category,
    COUNT(*) AS category_orders,
    SUM(paid_amount) AS category_net,
    SUM(quantity) AS category_units
  FROM member_lines
  GROUP BY customer_id, category
),

customer_category_ranked AS (
  SELECT
    customer_id,
    category,
    category_orders,
    category_net,
    category_units,
    ROUND(category_net / NULLIF(SUM(category_net) OVER (PARTITION BY customer_id), 0), 3) AS category_share,
    ROW_NUMBER() OVER (
      PARTITION BY customer_id
      ORDER BY category_net DESC, category_orders DESC, category
    ) AS category_rank
  FROM customer_category
),

top_category AS (
  SELECT
    customer_id,
    category       AS top_category,
    category_share AS top_category_share
  FROM customer_category_ranked
  WHERE category_rank = 1
),

/* concentration: a Herfindahl index over the category shares, 0.25 = evenly spread over four */
category_concentration AS (
  SELECT
    customer_id,
    ROUND(SUM(category_share * category_share), 3) AS category_hhi
  FROM customer_category_ranked
  GROUP BY customer_id
),

customer_product AS (
  SELECT
    customer_id,
    product_id,
    product_name,
    COUNT(*) AS product_orders,
    SUM(quantity) AS product_units,
    SUM(paid_amount) AS product_net
  FROM member_lines
  GROUP BY customer_id, product_id, product_name
),

top_product AS (
  SELECT customer_id, product_name AS top_product, product_orders AS top_product_orders
  FROM (
    SELECT
      customer_id,
      product_name,
      product_orders,
      ROW_NUMBER() OVER (
        PARTITION BY customer_id
        ORDER BY product_orders DESC, product_net DESC, product_id
      ) AS rn
    FROM customer_product
  ) ranked_products
  WHERE rn = 1
),

/* 9. The catalogue side: how each product sells and gets refunded */

product_stats AS (
  SELECT
    p.product_id,
    p.product_name,
    p.category,
    p.unit_price,
    p.in_stock,
    COUNT(ol.order_id)                              AS orders,
    COALESCE(SUM(ol.quantity), 0)                   AS units,
    COALESCE(SUM(ol.paid_amount), 0)                AS net_revenue,
    COALESCE(SUM(ol.is_refund), 0)                  AS refunds,
    COUNT(DISTINCT CASE WHEN ol.is_guest = 0 THEN ol.customer_id END) AS buyers
  FROM products p
  LEFT JOIN order_lines ol
    ON ol.product_id = p.product_id
  GROUP BY p.product_id, p.product_name, p.category, p.unit_price, p.in_stock
),

product_ranked AS (
  SELECT
    product_id,
    product_name,
    category,
    unit_price,
    in_stock,
    orders,
    units,
    net_revenue,
    buyers,
    ROUND(CAST(refunds AS numeric) / NULLIF(orders, 0), 3) AS product_refund_rate,
    ROUND(net_revenue / NULLIF(SUM(net_revenue) OVER (), 0), 3) AS revenue_share,
    RANK() OVER (PARTITION BY category ORDER BY net_revenue DESC) AS rank_in_category,
    RANK() OVER (ORDER BY net_revenue DESC) AS rank_overall
  FROM product_stats
),

/* a product is "refund prone" when its refund rate is above the catalogue average */
refund_prone_products AS (
  SELECT product_id, product_name, product_refund_rate
  FROM product_ranked
  WHERE product_refund_rate > (
    SELECT AVG(product_refund_rate) FROM product_ranked
  )
),

category_stats AS (
  SELECT
    category,
    COUNT(*) AS products,
    SUM(net_revenue) AS category_revenue,
    ROUND(AVG(product_refund_rate), 3) AS category_refund_rate,
    SUM(CASE WHEN in_stock THEN 0 ELSE 1 END) AS out_of_stock
  FROM product_ranked
  GROUP BY category
),

/* 10. Next best offer: the best seller of the favourite category */
/*     that the customer has never bought */

customer_product_grid AS (
  SELECT
    tc.customer_id,
    pr.product_id,
    pr.product_name,
    pr.category,
    pr.rank_in_category,
    pr.in_stock,
    pr.net_revenue
  FROM top_category tc
  JOIN product_ranked pr
    ON pr.category = tc.top_category
),

unbought_in_favourite AS (
  SELECT
    g.customer_id,
    g.product_id,
    g.product_name,
    g.rank_in_category,
    g.net_revenue
  FROM customer_product_grid g
  LEFT JOIN customer_product cp
    ON cp.customer_id = g.customer_id
   AND cp.product_id  = g.product_id
  WHERE cp.product_id IS NULL
    AND g.in_stock
),

next_best_offer AS (
  SELECT customer_id, product_name AS next_best_offer
  FROM (
    SELECT
      customer_id,
      product_name,
      ROW_NUMBER() OVER (
        PARTITION BY customer_id
        ORDER BY rank_in_category, net_revenue DESC, product_id
      ) AS rn
    FROM unbought_in_favourite
  ) offers
  WHERE rn = 1
),

/* how much of the in-stock catalogue each customer has never touched */
catalogue_whitespace AS (
  SELECT
    c.customer_id,
    COUNT(*) AS untried_in_stock
  FROM customer_dim c
  CROSS JOIN products p
  LEFT JOIN customer_product cp
    ON cp.customer_id = c.customer_id
   AND cp.product_id  = p.product_id
  WHERE cp.product_id IS NULL
    AND p.in_stock
  GROUP BY c.customer_id
),

/* 11. Risk: refunds on products that are refunded a lot anyway */

refund_exposure AS (
  SELECT
    m.customer_id,
    SUM(m.is_refund) AS refunds,
    SUM(CASE WHEN m.is_refund = 1 AND rp.product_id IS NOT NULL THEN 1 ELSE 0 END) AS refunds_on_prone,
    SUM(CASE WHEN m.is_refund = 1 AND rp.product_id IS NULL     THEN 1 ELSE 0 END) AS refunds_on_other
  FROM member_lines m
  LEFT JOIN refund_prone_products rp
    ON rp.product_id = m.product_id
  GROUP BY m.customer_id
),

/* refunds the product does not explain are the ones worth a look */
refund_attribution AS (
  SELECT
    customer_id,
    refunds,
    refunds_on_prone,
    refunds_on_other,
    CASE
      WHEN refunds = 0 THEN 'none'
      WHEN refunds_on_other = 0 THEN 'product driven'
      WHEN refunds_on_prone = 0 THEN 'customer driven'
      ELSE 'mixed'
    END AS refund_pattern
  FROM refund_exposure
),

/* orders more than twice the customer's own average: the join form of a correlated subquery */
outsized_orders AS (
  SELECT
    m.customer_id,
    COUNT(*) AS outsized_orders,
    SUM(CASE WHEN m.is_refund = 1 THEN 1 ELSE 0 END) AS outsized_refunded
  FROM member_lines m
  JOIN (
    SELECT customer_id, AVG(amount) AS avg_amount
    FROM member_lines
    GROUP BY customer_id
  ) own_avg
    ON own_avg.customer_id = m.customer_id
  WHERE m.amount > own_avg.avg_amount * 2
  GROUP BY m.customer_id
),

/* lines billed off the catalogue price (a discount or an uplift) */
price_exceptions AS (
  SELECT
    customer_id,
    COUNT(*) AS off_price_lines,
    ROUND(SUM(price_drift), 2) AS total_drift
  FROM member_lines
  WHERE ABS(price_drift) > 0.005
  GROUP BY customer_id
),

/* 12. Habits: when they buy */

customer_day_part AS (
  SELECT customer_id, day_part AS preferred_day_part, part_orders
  FROM (
    SELECT
      customer_id,
      day_part,
      COUNT(*) AS part_orders,
      ROW_NUMBER() OVER (PARTITION BY customer_id ORDER BY COUNT(*) DESC, day_part) AS rn
    FROM member_lines
    GROUP BY customer_id, day_part
  ) parts
  WHERE rn = 1
),

customer_weekday AS (
  SELECT customer_id,
         CASE order_dow
           WHEN 1 THEN 'Sun' WHEN 2 THEN 'Mon' WHEN 3 THEN 'Tue'
           WHEN 4 THEN 'Wed' WHEN 5 THEN 'Thu' WHEN 6 THEN 'Fri'
           ELSE 'Sat'
         END AS favourite_weekday
  FROM (
    SELECT
      customer_id,
      order_dow,
      ROW_NUMBER() OVER (PARTITION BY customer_id ORDER BY COUNT(*) DESC, order_dow) AS rn
    FROM member_lines
    GROUP BY customer_id, order_dow
  ) weekdays
  WHERE rn = 1
),

/* 13. Peers: the country, tier and signup cohort a customer sits in */

customer_base AS (
  SELECT
    d.customer_id,
    d.country,
    d.tier,
    d.signup_cohort,
    COALESCE(o.net_amount, 0)                 AS net_amount,
    COALESCE(o.orders, 0)                     AS orders,
    COALESCE(r.refund_rate, 0)                AS refund_rate
  FROM customer_dim d
  LEFT JOIN customer_orders o ON o.customer_id = d.customer_id
  LEFT JOIN customer_rates  r ON r.customer_id = d.customer_id
),

country_benchmark AS (
  SELECT
    country,
    COUNT(*) AS country_customers,
    ROUND(AVG(net_amount), 2) AS country_avg_net,
    ROUND(AVG(refund_rate), 3) AS country_avg_refund_rate
  FROM customer_base
  GROUP BY country
),

tier_benchmark AS (
  SELECT
    tier,
    ROUND(AVG(net_amount), 2) AS tier_avg_net,
    ROUND(AVG(orders), 1) AS tier_avg_orders
  FROM customer_base
  GROUP BY tier
),

cohort_benchmark AS (
  SELECT
    signup_cohort,
    COUNT(*) AS cohort_size,
    ROUND(AVG(net_amount), 2) AS cohort_avg_net
  FROM customer_base
  GROUP BY signup_cohort
),

/* the guest checkout, as the baseline a member's basket is measured against */
guest_baseline AS (
  SELECT
    COUNT(*) AS guest_orders,
    ROUND(AVG(amount), 2) AS guest_avg_order_value,
    ROUND(AVG(is_refund), 3) AS guest_refund_rate
  FROM order_lines
  WHERE is_guest = 1
),

/* 14. RFM: recency, frequency, monetary in quintiles */

rfm_base AS (
  SELECT
    o.customer_id,
    pr.as_of - CAST(o.last_order_at AS date) AS recency_days,
    o.orders AS frequency,
    o.net_amount AS monetary
  FROM customer_orders o
  CROSS JOIN params pr
),

rfm_scores AS (
  SELECT
    customer_id,
    recency_days,
    frequency,
    monetary,
    NTILE(5) OVER (ORDER BY recency_days DESC, customer_id) AS r_score,
    NTILE(5) OVER (ORDER BY frequency, customer_id)         AS f_score,
    NTILE(5) OVER (ORDER BY monetary, customer_id)          AS m_score
  FROM rfm_base
),

rfm_segments AS (
  SELECT
    customer_id,
    recency_days,
    r_score,
    f_score,
    m_score,
    CAST(r_score AS text) || CAST(f_score AS text) || CAST(m_score AS text) AS rfm_code,
    CASE
      WHEN r_score >= 4 AND f_score >= 4 AND m_score >= 4 THEN 'champion'
      WHEN f_score >= 4 AND m_score >= 3                  THEN 'loyal'
      WHEN r_score >= 4 AND f_score <= 2                  THEN 'promising'
      WHEN r_score <= 2 AND m_score >= 4                  THEN 'cannot lose'
      WHEN r_score <= 2 AND f_score >= 3                  THEN 'at risk'
      WHEN r_score <= 2                                   THEN 'hibernating'
      ELSE 'needs attention'
    END AS rfm_segment
  FROM rfm_scores
),

/* 15. Value: Pareto curve and share of the shop */

pareto AS (
  SELECT
    customer_id,
    net_amount,
    ROW_NUMBER() OVER (ORDER BY net_amount DESC, customer_id) AS value_rank,
    SUM(net_amount) OVER (
      ORDER BY net_amount DESC, customer_id
      ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
    ) AS running_net,
    SUM(net_amount) OVER () AS all_net,
    PERCENT_RANK() OVER (ORDER BY net_amount) AS net_percentile
  FROM customer_base
),

pareto_bands AS (
  SELECT
    customer_id,
    value_rank,
    ROUND(net_amount / NULLIF(all_net, 0) * 100, 2) AS pct_of_shop,
    ROUND(running_net / NULLIF(all_net, 0), 3) AS cumulative_share,
    /* PERCENT_RANK is a double precision; ROUND to a number of places takes a numeric */
    ROUND(CAST(net_percentile AS numeric), 3) AS net_percentile,
    CASE
      WHEN running_net - net_amount < all_net * 0.5 THEN 'A'
      WHEN running_net - net_amount < all_net * 0.8 THEN 'B'
      ELSE 'C'
    END AS value_band
  FROM pareto
),

/* 16. The health score: 0-100, five weighted parts */

health_inputs AS (
  SELECT
    d.customer_id,
    s.r_score,
    s.f_score,
    s.m_score,
    COALESCE(r.refund_rate, 0) AS refund_rate,
    COALESCE(cb.country_avg_refund_rate, 0) AS peer_refund_rate,
    COALESCE(mo.momentum, 'dormant') AS momentum,
    COALESCE(o.distinct_categories, 0) AS distinct_categories,
    (SELECT COUNT(DISTINCT category) FROM products) AS all_categories
  FROM customer_dim d
  LEFT JOIN rfm_segments      s  ON s.customer_id  = d.customer_id
  LEFT JOIN customer_rates    r  ON r.customer_id  = d.customer_id
  LEFT JOIN customer_orders   o  ON o.customer_id  = d.customer_id
  LEFT JOIN customer_momentum mo ON mo.customer_id = d.customer_id
  LEFT JOIN country_benchmark cb ON cb.country     = d.country
),

health_parts AS (
  SELECT
    customer_id,
    /* recency and frequency: 30 points */
    (COALESCE(r_score, 1) + COALESCE(f_score, 1) - 2) * 30.0 / 8 AS pts_engagement,
    /* monetary: 25 points */
    (COALESCE(m_score, 1) - 1) * 25.0 / 4 AS pts_value,
    /* refunds against the country's own rate: 20 points, lost as the rate climbs past it */
    GREATEST(0.0, LEAST(20.0, 20.0 - (refund_rate - peer_refund_rate) * 100)) AS pts_refunds,
    /* momentum: 15 points */
    CASE momentum
      WHEN 'growing'   THEN 15.0
      WHEN 'new spend' THEN 12.0
      WHEN 'steady'    THEN 10.0
      WHEN 'declining' THEN 4.0
      ELSE 0.0
    END AS pts_momentum,
    /* breadth over the catalogue's categories: 10 points */
    CAST(distinct_categories AS numeric) / NULLIF(all_categories, 0) * 10 AS pts_breadth
  FROM health_inputs
),

health_score AS (
  SELECT
    customer_id,
    ROUND(pts_engagement + pts_value + pts_refunds + pts_momentum + pts_breadth, 1) AS health_score,
    ROUND(pts_engagement, 1) AS pts_engagement,
    ROUND(pts_value, 1)      AS pts_value,
    ROUND(pts_refunds, 1)    AS pts_refunds,
    ROUND(pts_momentum, 1)   AS pts_momentum,
    ROUND(pts_breadth, 1)    AS pts_breadth
  FROM health_parts
),

health_ranked AS (
  SELECT
    customer_id,
    health_score,
    pts_engagement,
    pts_value,
    pts_refunds,
    pts_momentum,
    pts_breadth,
    DENSE_RANK() OVER (ORDER BY health_score DESC) AS health_rank,
    NTILE(4) OVER (ORDER BY health_score DESC, customer_id) AS health_quartile
  FROM health_score
)

/* The scorecard */

SELECT
  /* who */
  d.customer_id,
  d.name,
  d.city,
  d.country,
  d.market,
  d.tier,
  d.signup_cohort,
  d.tenure_days,
  d.newsletter_status,
  CASE
    WHEN d.signed_up_in_or_after_period = 1 AND d.signup_date > CAST(o.first_order_at AS date)
      THEN 'ordered before signup'
    ELSE 'ok'
  END AS signup_check,

  /* the verdict first */
  h.health_score,
  h.health_rank,
  CASE h.health_quartile
    WHEN 1 THEN 'thriving'
    WHEN 2 THEN 'healthy'
    WHEN 3 THEN 'watch'
    ELSE 'intervene'
  END AS health_band,
  s.rfm_code,
  s.rfm_segment,
  pb.value_band,

  /* value */
  o.orders,
  o.paid_orders,
  o.pending_orders,
  o.refunded_orders,
  o.gross_amount,
  o.net_amount,
  o.pending_amount,
  o.refunded_amount,
  lb.balance AS ledger_balance,
  pb.pct_of_shop,
  pb.cumulative_share,
  pb.value_rank,
  o.avg_order_value,
  ROUND(o.avg_order_value - gb.guest_avg_order_value, 2) AS aov_vs_guest,
  o.largest_order,

  /* against their peers */
  ROUND(o.net_amount / NULLIF(cb.country_avg_net, 0), 2) AS net_index_country,
  ROUND(o.net_amount / NULLIF(tb.tier_avg_net, 0), 2)    AS net_index_tier,
  ROUND(o.net_amount / NULLIF(hb.cohort_avg_net, 0), 2)  AS net_index_cohort,
  hb.cohort_size,

  /* cadence and momentum */
  s.recency_days,
  cc.avg_gap_days,
  cc.longest_gap_days,
  cc.gap_stddev,
  cc.same_day_repeats,
  o.active_weeks,
  mo.early_net,
  mo.late_net,
  mo.net_change,
  mo.momentum,
  bw.best_week,
  bw.best_week_net,
  lt.latest_moving_avg,

  /* what they buy */
  o.units,
  cr.units_per_order,
  o.distinct_products,
  o.distinct_categories,
  tc.top_category,
  tc.top_category_share,
  cs.category_refund_rate AS top_category_refund_rate,
  cs.out_of_stock         AS top_category_out_of_stock,
  ccn.category_hhi,
  tp.top_product,
  tp.top_product_orders,
  COALESCE(nbo.next_best_offer, '(bought the whole category)') AS next_best_offer,
  COALESCE(cw.untried_in_stock, 0) AS untried_in_stock,

  /* risk */
  cr.refund_rate,
  cr.refund_value_rate,
  ROUND(cr.refund_rate - cb.country_avg_refund_rate, 3) AS refund_rate_vs_country,
  ROUND(cr.refund_rate - gb.guest_refund_rate, 3)       AS refund_rate_vs_guest,
  ra.refund_pattern,
  ra.refunds_on_prone,
  ra.refunds_on_other,
  COALESCE(oo.outsized_orders, 0)   AS outsized_orders,
  COALESCE(oo.outsized_refunded, 0) AS outsized_refunded,
  COALESCE(pe.off_price_lines, 0)   AS off_price_lines,

  /* habits */
  dp.preferred_day_part,
  wd.favourite_weekday,
  cr.weekend_share,
  cr.note_share,

  /* the score's parts, so the number can be argued with */
  h.pts_engagement,
  h.pts_value,
  h.pts_refunds,
  h.pts_momentum,
  h.pts_breadth,

  /* one line for whoever picks the row up */
  CASE
    WHEN s.rfm_segment = 'champion' AND ra.refund_pattern IN ('none', 'product driven')
      THEN 'reward: early access to ' || COALESCE(nbo.next_best_offer, tc.top_category)
    WHEN s.rfm_segment IN ('cannot lose', 'at risk')
      THEN 'win back: personal note, offer on ' || tc.top_category
    WHEN ra.refund_pattern = 'customer driven' AND cr.refund_rate > cb.country_avg_refund_rate + 0.1
      THEN 'review refunds before the next order ships'
    WHEN mo.momentum = 'growing'
      THEN 'cross-sell: ' || COALESCE(nbo.next_best_offer, 'another category')
    WHEN d.newsletter_status <> 'subscribed' AND h.health_quartile <= 2
      THEN 'invite to the newsletter'
    WHEN mo.momentum IN ('declining', 'stopped')
      THEN 'nudge: reminder with ' || tp.top_product
    ELSE 'no action'
  END AS next_action,

  /* shop-wide context on every row */
  (SELECT COUNT(*) FROM customer_dim)                         AS customers_in_file,
  (SELECT SUM(net_amount) FROM customer_orders)               AS shop_net,
  (SELECT guest_orders FROM guest_baseline)                    AS guest_orders,
  (SELECT MIN(first_day) FROM params)                          AS period_start,
  (SELECT MAX(last_day) FROM params)                           AS period_end

FROM customer_dim d
LEFT JOIN customer_orders        o   ON o.customer_id   = d.customer_id
LEFT JOIN customer_rates         cr  ON cr.customer_id  = d.customer_id
LEFT JOIN ledger_balance         lb  ON lb.customer_id  = d.customer_id
LEFT JOIN customer_cadence       cc  ON cc.customer_id  = d.customer_id
LEFT JOIN customer_momentum      mo  ON mo.customer_id  = d.customer_id
LEFT JOIN latest_trend           lt  ON lt.customer_id  = d.customer_id
LEFT JOIN best_week              bw  ON bw.customer_id  = d.customer_id
LEFT JOIN top_category           tc  ON tc.customer_id  = d.customer_id
LEFT JOIN category_concentration ccn ON ccn.customer_id = d.customer_id
LEFT JOIN category_stats         cs  ON cs.category     = tc.top_category
LEFT JOIN top_product            tp  ON tp.customer_id  = d.customer_id
LEFT JOIN next_best_offer        nbo ON nbo.customer_id = d.customer_id
LEFT JOIN catalogue_whitespace   cw  ON cw.customer_id  = d.customer_id
LEFT JOIN refund_attribution     ra  ON ra.customer_id  = d.customer_id
LEFT JOIN outsized_orders        oo  ON oo.customer_id  = d.customer_id
LEFT JOIN price_exceptions       pe  ON pe.customer_id  = d.customer_id
LEFT JOIN customer_day_part      dp  ON dp.customer_id  = d.customer_id
LEFT JOIN customer_weekday       wd  ON wd.customer_id  = d.customer_id
LEFT JOIN country_benchmark      cb  ON cb.country      = d.country
LEFT JOIN tier_benchmark         tb  ON tb.tier         = d.tier
LEFT JOIN cohort_benchmark       hb  ON hb.signup_cohort = d.signup_cohort
LEFT JOIN rfm_segments           s   ON s.customer_id   = d.customer_id
LEFT JOIN pareto_bands           pb  ON pb.customer_id  = d.customer_id
LEFT JOIN health_ranked          h   ON h.customer_id   = d.customer_id
CROSS JOIN guest_baseline        gb
WHERE d.customer_id IN (
  SELECT customer_id
  FROM customer_orders
  WHERE orders > 0
)
ORDER BY
  h.health_score DESC,
  o.net_amount DESC,
  d.customer_id;
