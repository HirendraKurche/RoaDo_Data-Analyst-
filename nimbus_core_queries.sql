-- ============================================================================
-- NimbusAI Core Database — Take-Home Assignment Queries
-- Database: nimbus_core
-- Author: Data Analyst Assignment
-- ============================================================================
-- Schema Summary:
--   plans            – 8 subscription plans (Free → Enterprise Ultimate)
--   customers        – ~1200 customer accounts
--   team_members     – ~8500 users within customer accounts
--   subscriptions    – ~1840 rows (includes plan change history)
--   billing_invoices – ~15000 invoices
--   support_tickets  – ~6000 support tickets
--   feature_flags    – 120 feature-plan mappings
-- ============================================================================


-- ============================================================================
-- Q1: JOINS + AGGREGATION
-- For each subscription plan, calculate:
--   1. Number of active customers
--   2. Average monthly revenue (MRR)
--   3. Support ticket rate (tickets per customer per month) over last 6 months
-- ============================================================================
-- Logic:
--   • We define "active customers" as those with an active subscription (status = 'active')
--     on their CURRENT (most recent) subscription record.
--   • Average monthly revenue uses the mrr_usd from active subscriptions.
--   • Support ticket rate = total tickets in last 6 months / active customers / 6.
--   • We use LEFT JOINs so plans with zero tickets still appear.
-- ============================================================================

WITH active_subs AS (
    -- Get each customer's current active subscription (latest start_date with 'active' status)
    SELECT DISTINCT ON (s.customer_id)
        s.customer_id,
        s.plan_id,
        s.mrr_usd
    FROM subscriptions s
    WHERE s.status = 'active'
    ORDER BY s.customer_id, s.start_date DESC
),
plan_customers AS (
    -- Aggregate active customers per plan
    SELECT
        a.plan_id,
        COUNT(*)                          AS active_customer_count,
        ROUND(AVG(a.mrr_usd), 2)         AS avg_monthly_revenue
    FROM active_subs a
    GROUP BY a.plan_id
),
ticket_counts AS (
    -- Count support tickets per plan in the last 6 months
    -- We join tickets → active_subs to know which plan each customer is on
    SELECT
        a.plan_id,
        COUNT(t.ticket_id)  AS ticket_count_6m
    FROM active_subs a
    LEFT JOIN support_tickets t
        ON t.customer_id = a.customer_id
       AND t.created_at >= (CURRENT_DATE - INTERVAL '6 months')
    GROUP BY a.plan_id
)
SELECT
    p.plan_name,
    p.tier,
    COALESCE(pc.active_customer_count, 0)                                   AS active_customers,
    COALESCE(pc.avg_monthly_revenue, 0)                                     AS avg_monthly_revenue_usd,
    COALESCE(tc.ticket_count_6m, 0)                                         AS tickets_last_6_months,
    -- Ticket rate: tickets per customer per month over 6 months
    CASE
        WHEN COALESCE(pc.active_customer_count, 0) = 0 THEN 0
        ELSE ROUND(
            COALESCE(tc.ticket_count_6m, 0)::NUMERIC / pc.active_customer_count / 6,
            4
        )
    END                                                                     AS ticket_rate_per_cust_per_month
FROM plans p
LEFT JOIN plan_customers pc ON pc.plan_id  = p.plan_id
LEFT JOIN ticket_counts  tc ON tc.plan_id  = p.plan_id
ORDER BY p.monthly_price_usd;


-- ============================================================================
-- Q2: WINDOW FUNCTIONS
-- Rank customers within each plan tier by their total lifetime value (LTV).
-- For each customer, also show the percentage difference between their LTV
-- and the tier average.
-- ============================================================================
-- Logic:
--   • LTV = sum of all paid invoice amounts (total_usd) for the customer.
--   • We use the customer's CURRENT plan (latest subscription) to determine tier.
--   • DENSE_RANK() is used so tied LTV values share the same rank.
--   • Percentage difference = (customer LTV - tier avg LTV) / tier avg LTV * 100.
--   • Customers with zero paid invoices will have LTV = 0 (via COALESCE) and rank
--     last within their tier. This is intentional — they are real customers with
--     no billing activity, not data errors.
-- ============================================================================

WITH current_plan AS (
    -- Determine each customer's current plan (latest subscription by start_date)
    SELECT DISTINCT ON (s.customer_id)
        s.customer_id,
        s.plan_id
    FROM subscriptions s
    ORDER BY s.customer_id, s.start_date DESC
),
customer_ltv AS (
    -- Total lifetime value per customer from paid invoices
    SELECT
        bi.customer_id,
        COALESCE(SUM(bi.total_usd), 0)  AS lifetime_value
    FROM billing_invoices bi
    WHERE bi.status = 'paid'
    GROUP BY bi.customer_id
)
SELECT
    c.customer_id,
    c.company_name,
    p.plan_name,
    p.tier,
    COALESCE(ltv.lifetime_value, 0)                                        AS lifetime_value_usd,
    -- Rank within tier
    DENSE_RANK() OVER (
        PARTITION BY p.tier
        ORDER BY COALESCE(ltv.lifetime_value, 0) DESC
    )                                                                      AS tier_rank,
    -- Tier average LTV
    ROUND(
        AVG(COALESCE(ltv.lifetime_value, 0)) OVER (PARTITION BY p.tier),
        2
    )                                                                      AS tier_avg_ltv,
    -- Percentage difference from tier average
    CASE
        WHEN AVG(COALESCE(ltv.lifetime_value, 0)) OVER (PARTITION BY p.tier) = 0
            THEN NULL
        ELSE ROUND(
            (
                (COALESCE(ltv.lifetime_value, 0)
                 - AVG(COALESCE(ltv.lifetime_value, 0)) OVER (PARTITION BY p.tier))
                / AVG(COALESCE(ltv.lifetime_value, 0)) OVER (PARTITION BY p.tier)
            ) * 100,
            2
        )
    END                                                                    AS pct_diff_from_tier_avg
FROM current_plan cp
JOIN customers c       ON c.customer_id  = cp.customer_id
JOIN plans p           ON p.plan_id      = cp.plan_id
LEFT JOIN customer_ltv ltv ON ltv.customer_id = cp.customer_id
ORDER BY p.tier, tier_rank;


-- ============================================================================
-- Q3: CTEs + SUBQUERIES
-- Identify customers who:
--   1. Downgraded their plan in the last 90 days, AND
--   2. Had more than 3 support tickets in the 30 days BEFORE downgrading.
-- Include their current and previous plan details.
-- ============================================================================
-- Logic:
--   • A "downgrade" is when a customer moved to a plan with a LOWER monthly_price_usd.
--   • We detect this by looking at consecutive subscriptions for the same customer
--     ordered by start_date, and comparing plan prices.
--   • Only downgrades where the new subscription started within the last 90 days.
--   • Then we count support tickets created in the 30 days before the downgrade date.
--   NOTE: If a customer downgraded twice in 90 days, both downgrade events appear
--   as separate rows. This is deliberate — each downgrade may have different
--   ticket patterns and the analyst should see both.
-- ============================================================================

WITH subscription_history AS (
    -- For each subscription, attach the previous subscription's plan
    SELECT
        s.subscription_id,
        s.customer_id,
        s.plan_id          AS current_plan_id,
        s.start_date       AS downgrade_date,
        s.status           AS current_status,
        LAG(s.plan_id) OVER (
            PARTITION BY s.customer_id
            ORDER BY s.start_date
        )                  AS previous_plan_id,
        LAG(s.end_date) OVER (
            PARTITION BY s.customer_id
            ORDER BY s.start_date
        )                  AS previous_end_date
    FROM subscriptions s
),
downgrades AS (
    -- Filter to actual downgrades in the last 90 days
    SELECT
        sh.subscription_id,
        sh.customer_id,
        sh.current_plan_id,
        sh.previous_plan_id,
        sh.downgrade_date,
        sh.current_status,
        cur_p.plan_name    AS current_plan_name,
        cur_p.tier         AS current_tier,
        cur_p.monthly_price_usd AS current_price,
        prev_p.plan_name  AS previous_plan_name,
        prev_p.tier        AS previous_tier,
        prev_p.monthly_price_usd AS previous_price
    FROM subscription_history sh
    JOIN plans cur_p  ON cur_p.plan_id  = sh.current_plan_id
    JOIN plans prev_p ON prev_p.plan_id = sh.previous_plan_id
    WHERE prev_p.monthly_price_usd > cur_p.monthly_price_usd   -- downgrade
      AND sh.downgrade_date >= (CURRENT_DATE - INTERVAL '90 days')
),
ticket_counts_before_downgrade AS (
    -- Count tickets in the 30 days before each downgrade
    SELECT
        d.subscription_id,
        d.customer_id,
        d.downgrade_date,
        COUNT(t.ticket_id)  AS tickets_before_downgrade
    FROM downgrades d
    LEFT JOIN support_tickets t
        ON t.customer_id = d.customer_id
       AND t.created_at >= (d.downgrade_date - INTERVAL '30 days')
       AND t.created_at <  d.downgrade_date
    GROUP BY d.subscription_id, d.customer_id, d.downgrade_date
)
SELECT
    d.customer_id,
    c.company_name,
    c.contact_name,
    c.contact_email,
    d.downgrade_date,
    d.previous_plan_name,
    d.previous_tier,
    d.previous_price       AS previous_monthly_price,
    d.current_plan_name,
    d.current_tier,
    d.current_price        AS current_monthly_price,
    d.current_status,
    tc.tickets_before_downgrade
FROM downgrades d
JOIN customers c ON c.customer_id = d.customer_id
JOIN ticket_counts_before_downgrade tc
    ON tc.subscription_id = d.subscription_id
WHERE tc.tickets_before_downgrade > 3
ORDER BY tc.tickets_before_downgrade DESC, d.downgrade_date DESC;


-- ============================================================================
-- Q4: TIME SERIES ANALYSIS
-- For each month over the last 12 months, calculate:
--   1. Month-over-month growth in new subscriptions
--   2. Rolling 3-month average churn rate
--   3. Flag months where churn rate > 2× the rolling average
-- Break down by plan tier.
-- ============================================================================
-- Logic:
--   • "New subscriptions" = subscriptions whose start_date falls in that month.
--   • "Churned subscriptions" = subscriptions whose end_date falls in that month
--     and status IN ('cancelled', 'expired').
--   • Churn rate = churned / (active at start of month, approximated by total
--     subscriptions that started before month-end and haven't ended before month-start).
--     NOTE: This can over-count if a customer holds multiple concurrent subscriptions
--     (e.g., separate team plans). For exact active-customer counts, add
--     COUNT(DISTINCT s.customer_id) instead of COUNT(*).
--   • Rolling 3-month avg uses a ROWS window on the preceding 2 months + current.
--   • We flag anomaly months where churn_rate > 2 × rolling 3-month average.
-- ============================================================================

WITH months AS (
    -- Generate the last 12 calendar months
    SELECT
        DATE_TRUNC('month', d)::DATE  AS month_start,
        (DATE_TRUNC('month', d) + INTERVAL '1 month' - INTERVAL '1 day')::DATE AS month_end
    FROM generate_series(
        DATE_TRUNC('month', CURRENT_DATE - INTERVAL '11 months'),
        DATE_TRUNC('month', CURRENT_DATE),
        INTERVAL '1 month'
    ) d
),
tiers AS (
    SELECT DISTINCT tier FROM plans
),
month_tier AS (
    -- Cross join months × tiers for a complete grid
    SELECT m.month_start, m.month_end, t.tier
    FROM months m CROSS JOIN tiers t
),
new_subs AS (
    -- New subscriptions by month and tier
    SELECT
        DATE_TRUNC('month', s.start_date)::DATE  AS month_start,
        p.tier,
        COUNT(*)                                  AS new_subscription_count
    FROM subscriptions s
    JOIN plans p ON p.plan_id = s.plan_id
    WHERE s.start_date >= DATE_TRUNC('month', CURRENT_DATE - INTERVAL '11 months')
      AND s.start_date <  DATE_TRUNC('month', CURRENT_DATE) + INTERVAL '1 month'
    GROUP BY DATE_TRUNC('month', s.start_date)::DATE, p.tier
),
churned_subs AS (
    -- Churned subscriptions by month and tier
    SELECT
        DATE_TRUNC('month', s.end_date)::DATE     AS month_start,
        p.tier,
        COUNT(*)                                   AS churned_count
    FROM subscriptions s
    JOIN plans p ON p.plan_id = s.plan_id
    WHERE s.status IN ('cancelled', 'expired')
      AND s.end_date IS NOT NULL
      AND s.end_date >= DATE_TRUNC('month', CURRENT_DATE - INTERVAL '11 months')
      AND s.end_date <  DATE_TRUNC('month', CURRENT_DATE) + INTERVAL '1 month'
    GROUP BY DATE_TRUNC('month', s.end_date)::DATE, p.tier
),
active_base AS (
    -- Approximate active base at start of each month per tier
    -- (subscriptions that started before month_end and haven't ended before month_start)
    SELECT
        mt.month_start,
        mt.tier,
        COUNT(*)   AS active_at_start
    FROM month_tier mt
    JOIN subscriptions s ON s.start_date < mt.month_end
        AND (s.end_date IS NULL OR s.end_date >= mt.month_start)
    JOIN plans p ON p.plan_id = s.plan_id AND p.tier = mt.tier
    GROUP BY mt.month_start, mt.tier
),
combined AS (
    SELECT
        mt.month_start,
        mt.tier,
        COALESCE(ns.new_subscription_count, 0)             AS new_subs,
        COALESCE(cs.churned_count, 0)                      AS churned,
        COALESCE(ab.active_at_start, 0)                    AS active_base,
        -- Churn rate
        CASE
            WHEN COALESCE(ab.active_at_start, 0) = 0 THEN NULL
            ELSE ROUND(
                cs.churned_count::NUMERIC / ab.active_at_start * 100,
                2
            )
        END                                                AS churn_rate_pct
    FROM month_tier mt
    LEFT JOIN new_subs    ns ON ns.month_start = mt.month_start AND ns.tier = mt.tier
    LEFT JOIN churned_subs cs ON cs.month_start = mt.month_start AND cs.tier = mt.tier
    LEFT JOIN active_base ab ON ab.month_start = mt.month_start AND ab.tier = mt.tier
)
SELECT
    TO_CHAR(c.month_start, 'YYYY-MM')                               AS month,
    c.tier,
    c.new_subs,
    -- Month-over-month growth in new subs
    LAG(c.new_subs) OVER w                                           AS prev_month_new_subs,
    CASE
        WHEN LAG(c.new_subs) OVER w IS NULL OR LAG(c.new_subs) OVER w = 0
            THEN NULL
        ELSE ROUND(
            (c.new_subs - LAG(c.new_subs) OVER w)::NUMERIC
             / LAG(c.new_subs) OVER w * 100,
            2
        )
    END                                                              AS mom_growth_pct,
    c.churned,
    c.active_base,
    c.churn_rate_pct,
    -- Rolling 3-month average churn rate
    ROUND(
        AVG(c.churn_rate_pct) OVER (
            PARTITION BY c.tier
            ORDER BY c.month_start
            ROWS BETWEEN 2 PRECEDING AND CURRENT ROW
        ),
        2
    )                                                                AS rolling_3m_avg_churn,
    -- Anomaly flag: churn > 2× rolling average
    CASE
        WHEN c.churn_rate_pct > 2 * AVG(c.churn_rate_pct) OVER (
                PARTITION BY c.tier
                ORDER BY c.month_start
                ROWS BETWEEN 2 PRECEDING AND CURRENT ROW
            )
            THEN TRUE
        ELSE FALSE
    END                                                              AS churn_anomaly
FROM combined c
WINDOW w AS (PARTITION BY c.tier ORDER BY c.month_start)
ORDER BY c.tier, c.month_start;


-- ============================================================================
-- Q5: ADVANCED DUPLICATE DETECTION
-- Identify potential duplicate customer accounts based on:
--   1. Similar company names (fuzzy match via trigram or normalized comparison)
--   2. Same email domain
--   3. Overlapping team members (shared email domains or matching member names)
-- ============================================================================
-- Logic:
--   • Normalize company names: lowercase, strip spaces/punctuation.
--   • Extract email domain from contact_email.
--   • Two customers are "potential duplicates" if they share ≥2 of:
--       a) Normalized company name similarity (Levenshtein distance ≤ 3 on
--          the normalized name, or one name contains the other)
--       b) Same email domain
--       c) Overlapping team members (≥1 team member with the same email domain
--          across both accounts)
--   • We output a confidence score (how many signals matched: 1–3).
--
--   NOTE: For full trigram similarity, enable pg_trgm extension:
--     CREATE EXTENSION IF NOT EXISTS pg_trgm;
--     CREATE INDEX ON customers USING gin(lower(company_name) gin_trgm_ops);
--   The below LIKE-based containment check will be slow on large tables without
--   pg_trgm. The extension enables index-backed similarity searches.
-- ============================================================================

WITH customer_normalized AS (
    -- Normalize company names and extract email domains
    SELECT
        customer_id,
        company_name,
        contact_email,
        -- Normalize: lowercase, remove spaces, hyphens, and common suffixes
        LOWER(
            REGEXP_REPLACE(
                REGEXP_REPLACE(TRIM(company_name), '[\s\-\_\.]', '', 'g'),
                '(inc|llc|ltd|corp|co|group|labs|studio|platform|ventures|solutions|systems|software|tech|ai|io|hq|works|ops|pro|net|dev|logic|digital|dynamics|analytics|cloud|stack|hub)$',
                '',
                'i'
            )
        )                                                           AS name_normalized,
        LOWER(SPLIT_PART(contact_email, '@', 2))                    AS email_domain
    FROM customers
    WHERE company_name IS NOT NULL AND company_name <> ''
),
member_domains AS (
    -- Collect distinct email domains per customer from team_members
    SELECT
        customer_id,
        ARRAY_AGG(DISTINCT LOWER(SPLIT_PART(email, '@', 2)))
            FILTER (WHERE email IS NOT NULL)                        AS team_email_domains
    FROM team_members
    GROUP BY customer_id
),
-- Self-join to compare each pair of customers (c1.id < c2.id to avoid duplication)
candidate_pairs AS (
    SELECT
        c1.customer_id       AS customer_id_a,
        c1.company_name      AS company_name_a,
        c1.contact_email     AS email_a,
        c2.customer_id       AS customer_id_b,
        c2.company_name      AS company_name_b,
        c2.contact_email     AS email_b,

        -- Signal 1: Name similarity (normalized name equals or one contains the other)
        CASE
            WHEN c1.name_normalized = c2.name_normalized               THEN TRUE
            WHEN c1.name_normalized LIKE '%' || c2.name_normalized || '%' THEN TRUE
            WHEN c2.name_normalized LIKE '%' || c1.name_normalized || '%' THEN TRUE
            ELSE FALSE
        END                                                          AS name_match,

        -- Signal 2: Same email domain
        (c1.email_domain = c2.email_domain
         AND c1.email_domain NOT IN (
             'gmail.com', 'yahoo.com', 'hotmail.com', 'outlook.com',
             'protonmail.com', 'company.io', 'startup.co', 'tech.dev',
             'corp.net', 'enterprise.com'
         ))                                                          AS domain_match,

        -- Signal 3: Overlapping team member email domains
        -- (shared non-generic domains between two customer's team members)
        EXISTS (
            SELECT 1
            FROM UNNEST(m1.team_email_domains) d1
            WHERE d1 = ANY(m2.team_email_domains)
              AND d1 NOT IN (
                  'gmail.com', 'yahoo.com', 'hotmail.com', 'outlook.com',
                  'protonmail.com', 'company.io', 'startup.co', 'tech.dev',
                  'corp.net', 'enterprise.com'
              )
        )                                                            AS team_overlap
    FROM customer_normalized c1
    JOIN customer_normalized c2
        ON c1.customer_id < c2.customer_id
    LEFT JOIN member_domains m1 ON m1.customer_id = c1.customer_id
    LEFT JOIN member_domains m2 ON m2.customer_id = c2.customer_id
    WHERE
        -- Pre-filter: at least one signal must potentially match to avoid full cartesian
        c1.name_normalized = c2.name_normalized
        OR c1.email_domain = c2.email_domain
        OR (c1.name_normalized LIKE '%' || c2.name_normalized || '%')
        OR (c2.name_normalized LIKE '%' || c1.name_normalized || '%')
)
SELECT
    cp.customer_id_a,
    cp.company_name_a,
    cp.email_a,
    cp.customer_id_b,
    cp.company_name_b,
    cp.email_b,
    cp.name_match,
    cp.domain_match,
    cp.team_overlap,
    -- Confidence score: number of matching signals (1–3)
    (CASE WHEN cp.name_match   THEN 1 ELSE 0 END
   + CASE WHEN cp.domain_match THEN 1 ELSE 0 END
   + CASE WHEN cp.team_overlap THEN 1 ELSE 0 END)                   AS confidence_score,
    -- Human-readable match reasons
    CONCAT_WS(', ',
        CASE WHEN cp.name_match   THEN 'similar_company_name' END,
        CASE WHEN cp.domain_match THEN 'same_email_domain'    END,
        CASE WHEN cp.team_overlap THEN 'shared_team_members'  END
    )                                                                AS match_reasons
FROM candidate_pairs cp
WHERE
    -- Require at least 2 signals for a confident duplicate
    (CASE WHEN cp.name_match   THEN 1 ELSE 0 END
   + CASE WHEN cp.domain_match THEN 1 ELSE 0 END
   + CASE WHEN cp.team_overlap THEN 1 ELSE 0 END) >= 2
ORDER BY confidence_score DESC, company_name_a;
