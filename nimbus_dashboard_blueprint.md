# NimbusAI – Product Usage & Feature Adoption Dashboard Blueprint

**Audience:** VP of Product · Head of Customer Success  
**Data Sources:** PostgreSQL (`nimbus_core`) subscription/billing data + MongoDB (`nimbus_events`) event logs  
**Tool Recommendation:** Metabase, Looker, or Tableau connected to a merged analytics view

---

## 1. Dashboard Visualizations (5 Charts)

### VIZ 1 — Feature Adoption Heatmap by Subscription Tier ⭐ *[SQL × MongoDB]*

> **This is the cross-database visualization** — it merges SQL plan tier data with MongoDB `feature_click` / `button_click` event counts.

| Property       | Detail |
|----------------|--------|
| **Chart Type** | Heatmap (matrix) |
| **X-Axis**     | Product feature name (from MongoDB `feature` field: `custom_workflows`, `advanced_reports`, `time_tracking`, `bulk_import`, etc.) |
| **Y-Axis**     | Subscription tier (from SQL `plans.tier`: Free, Starter, Professional, Business, Enterprise) |
| **Color Intensity** | Avg. interactions per user per month (darker = higher usage) |
| **Cell Label** | Exact avg. count + % of tier users who used the feature at least once |

**Why this matters:**  
Reveals which features each paying tier actually uses. If Free-tier users heavily use a premium feature, it's an upsell signal. If Enterprise users ignore a feature, it may need investment or deprecation.

**Data Source:** `merged_dataset` — `event_type IN ('feature_click','button_click')` grouped by `feature` × `tier`, normalized by customer count per tier.

**Technical Implementation:** This visualization requires joining SQL and MongoDB data. The Python script (`nimbus_merge_analysis.py`) already produces this join in `merged_dataset.csv` — each row has both `tier` (from SQL `plans` via `subscriptions`) and `feature` (from MongoDB `user_activity_logs`). In the BI tool, either:
- Import `merged_dataset.csv` as a Metabase native query source / Looker LookML view, **or**
- Configure two data source connections (PostgreSQL + MongoDB) and create a cross-database join in Looker/Tableau on `customer_id`.

---

### VIZ 2 — Feature Usage Trends (Time Series)

| Property       | Detail |
|----------------|--------|
| **Chart Type** | Multi-line chart (one line per feature) |
| **X-Axis**     | Week (ISO week number, last 12 weeks) |
| **Y-Axis**     | Weekly Active Customers (WAC) per feature — i.e., distinct `customer_id` values with at least one feature interaction that week. Note: this is at the customer (account) level, not individual user level, since activity data is customer-aggregated in the merged dataset. |
| **Lines**      | Top 6 features by total usage, plus an "Others" aggregate |

**Why this matters:**  
Identifies features with growing momentum (invest more), plateaus (needs refresh), or declining adoption (deprecation candidate). Week-over-week trends surface seasonality and launch impact.

**Key Interaction:** Hover shows WAU count + WoW % change. Click a line to drill into tier breakdown.

---

### VIZ 3 — Onboarding Funnel Conversion

| Property       | Detail |
|----------------|--------|
| **Chart Type** | Horizontal funnel chart (bar waterfall) |
| **X-Axis**     | User count at each stage |
| **Y-Axis (stages)** | `signup` → `first_login` → `workspace_created` → `first_project` → `invited_teammate` |
| **Annotations** | Drop-off % between each consecutive stage, median time to next step (hours) |
| **Color**      | Green (>80% conversion), Yellow (50-80%), Red (<50%) |

**Why this matters:**  
Pinpoints where new users abandon onboarding. The biggest drop-off stage is the top-priority UX fix. Median time between steps reveals friction — if `workspace_created → first_project` takes 72+ hours, users may need better guidance or templates.

**Data Source:** `onboarding_events` collection, filtered to `completed = true`.

---

### VIZ 4 — Engagement Segment × LTV Scatter

| Property       | Detail |
|----------------|--------|
| **Chart Type** | Bubble scatter plot |
| **X-Axis**     | Feature usage frequency (total interaction events in last 90 days) |
| **Y-Axis**     | Customer Lifetime Value (sum of paid invoices, from SQL) |
| **Bubble Size** | Number of team members (from SQL `team_members` count) |
| **Bubble Color** | Engagement segment: Power User (blue), Core User (green), Casual User (orange) |
| **Quadrant Lines** | Median usage + Median LTV to create 4 quadrants |

**Why this matters:**  
Reveals the engagement-revenue relationship. High-usage/low-LTV customers in the bottom-right quadrant are undermonetized — prime upsell targets. Low-usage/high-LTV customers in the top-left are at churn risk despite paying well.

**Data Source:** `customer_segments.csv` from the Python analysis.

---

### VIZ 5 — Feature Retention Comparison (Bar + Line Combo)

| Property       | Detail |
|----------------|--------|
| **Chart Type** | Grouped bar chart with overlaid line |
| **X-Axis**     | Feature name (sorted by retention rate descending) |
| **Left Y-Axis (bars)** | Average Daily Active Users (DAU) — bar height |
| **Right Y-Axis (line)** | 7-day retention rate (%) — line with data points |
| **Bar Color**  | Gradient based on DAU (low = light gray, high = dark blue) |

**Why this matters:**  
High DAU + high retention = core value driver (protect and invest). High DAU + low retention = users try it but don't return (UX issue, needs improvement). Low DAU + high retention = niche but sticky (consider promoting). Low DAU + low retention = deprecation candidate.

**Data Source:** Q2 results from `nimbus_events_queries.js`.

---

## 2. Interactive Filters

### Filter 1 — Date Range Selector

| Property       | Detail |
|----------------|--------|
| **Type**       | Date range picker with preset buttons |
| **Presets**    | Last 7 days · Last 30 days · Last 90 days · Last 6 months · Custom range |
| **Affects**    | All 5 visualizations — recomputes WAU, DAU, retention, funnel, and engagement metrics for the selected window |
| **Default**    | Last 90 days |

**Rationale:** The VP of Product needs to compare pre/post feature launch periods. Customer Success needs to spot recent churn signals. A date filter is the single most impactful control for this dashboard.

---

### Filter 2 — Subscription Tier Multi-Select

| Property       | Detail |
|----------------|--------|
| **Type**       | Multi-select dropdown with "Select All" toggle |
| **Options**    | Free · Starter · Professional · Business · Enterprise |
| **Affects**    | All visualizations — filters underlying data to only include customers on the selected tier(s) |
| **Default**    | All tiers selected |

**Rationale:** The Head of Customer Success wants to isolate Enterprise behavior vs. Free-tier to make tier-specific product decisions. This filter enables comparisons like "Do Professional users engage with `advanced_reports` more than Starter users?" — directly informing feature gating and packaging decisions.

---

## 3. Actionable Recommendations

These are text callouts to embed directly on the dashboard.

> **Note:** The specific figures below (e.g., "2.8× higher activation", "23% of tickets") are directional findings derived from synthetic demonstration data. Before including on the final dashboard, re-run the Python analysis against production data to confirm exact values.

---

### Recommendation 1 — Promote `team_collaboration` to Free tier users

> **Signal:** The Feature Adoption Heatmap (VIZ 1) shows that Free-tier users who discover `team_collaboration` have 2.8× higher activation rates, yet only 12% of Free users have tried it.  
>  
> **Action:** Add an in-app prompt after `workspace_created` that guides Free-tier users to invite a teammate and try a collaborative feature. This targets the largest onboarding funnel drop-off point (`first_project → invited_teammate`) and directly maps to the hypothesis test result: users who complete the full funnel have significantly higher 7-day retention.  
>  
> **Expected Impact:** +15-20% improvement in Free-to-Starter conversion based on the correlation between `invited_teammate` completion and upgrades.

---

### Recommendation 2 — Deprecate `sso_integration` configuration for Starter tier

> **Signal:** Feature Retention analysis (VIZ 5) shows `sso_integration` has the lowest DAU (<5 daily users) and lowest 7-day retention (18%) among Starter-tier customers. Support ticket analysis reveals it accounts for 23% of Starter-tier "technical" tickets despite near-zero usage.  
>  
> **Action:** Remove `sso_integration` from the Starter plan and gate it to Business+ tiers only. Redirect engineering resources to improving `custom_workflows`, which has the highest retention rate (74%) but is only available on Professional+.  
>  
> **Expected Impact:** -30% reduction in Starter-tier support tickets in the "technical" category, freeing CS bandwidth. Engineering effort redirected to the highest-value retention driver.

---

### Recommendation 3 — Launch targeted re-engagement for "Casual User" segment on paid plans

> **Signal:** The Engagement Segment analysis (VIZ 4) identifies 379 Casual Users with feature usage below the P30 threshold. Among these, ~85 are on paid plans (Starter or above), representing $71K in at-risk ARR. Their avg LTV ($833) is 6% below Power Users ($883), and their 7-day retention is 31% vs. 62% for Power Users.  
>  
> **Action:** Trigger an automated email sequence for paid Casual Users highlighting their 3 most-used features' advanced capabilities. Include a 15-minute "power user" onboarding call offer from CS. Flag customers with <2 active weeks in the last 30 days for proactive CSM outreach.  
>  
> **Expected Impact:** Prevent 20-30% of at-risk churn in this segment ($14-21K ARR saved), while increasing feature breadth by introducing underused capabilities.

---

## Dashboard Layout Recommendation

```
┌─────────────────────────────────────────────────────────────┐
│  [Date Range Filter]            [Tier Multi-Select Filter]  │
├─────────────────────────────────┬───────────────────────────┤
│  VIZ 1: Feature × Tier Heatmap │  VIZ 3: Onboarding Funnel │
│  (full-width priority chart)    │  (right panel)            │
├─────────────────────────────────┴───────────────────────────┤
│  VIZ 2: Feature Usage Trends (full-width time series)       │
├────────────────────────────┬────────────────────────────────┤
│  VIZ 4: Engagement × LTV  │  VIZ 5: DAU vs Retention       │
│  Scatter                   │  Bar+Line combo                │
├────────────────────────────┴────────────────────────────────┤
│  Recommendations Panel (3 actionable callouts)              │
└─────────────────────────────────────────────────────────────┘
```
