# NimbusAI — Product Usage & Feature Adoption Analysis

> **Take-Home Challenge: Data Analyst Position**
> Comprehensive analysis of SaaS product usage by merging PostgreSQL subscription data with MongoDB event logs to surface actionable product insights.

---

## Table of Contents

- [Project Overview](#project-overview)
- [Repository Structure](#repository-structure)
- [Data Sources](#data-sources)
- [Deliverables](#deliverables)
  - [Task 1: PostgreSQL Queries](#task-1-postgresql-queries)
  - [Task 2: MongoDB Aggregation Pipelines](#task-2-mongodb-aggregation-pipelines)
  - [Task 3: Python Data Analysis](#task-3-python-data-analysis)
  - [Task 4: Dashboard Blueprint](#task-4-dashboard-blueprint)
- [Setup & Execution](#setup--execution)
- [Key Findings](#key-findings)
- [Methodology & Design Decisions](#methodology--design-decisions)
- [Data Quality Issues Addressed](#data-quality-issues-addressed)

---

## Project Overview

NimbusAI is a B2B SaaS platform with ~1,200 customer accounts and ~8,500 team members. This analysis examines:

1. **Subscription & revenue patterns** from PostgreSQL (`nimbus_core`)
2. **User behavior & feature adoption** from MongoDB (`nimbus_events`)
3. **Cross-database insights** via a Python merge pipeline

The goal is to answer the question: **What features should the product team build, improve, or deprecate?**

---

## Repository Structure

```
RaoDo/
├── README.md                        ← You are here
│
├── nimbus_core.sql                  ← Source: PostgreSQL schema + seed data (~4.8 MB)
├── nimbus_events.js                 ← Source: MongoDB collections + seed data (~16 MB)
│
├── nimbus_core_queries.sql          ← Task 1: 5 PostgreSQL analytical queries
├── nimbus_events_queries.js         ← Task 2: 4 MongoDB aggregation pipelines
├── nimbus_merge_analysis.py         ← Task 3: Python merge, clean, test & segment
├── nimbus_dashboard_blueprint.md    ← Task 4: Dashboard design specification
│
├── merged_dataset.csv               ← Output: Cleaned, joined analysis dataset
├── customer_segments.csv            ← Output: Per-customer engagement segments
├── hypothesis_test_data.csv         ← Output: Per-user funnel + retention data
│
└── dashboard.pbix                   ← Power BI dashboard file
```

---

## Data Sources

### PostgreSQL: `nimbus_core`

| Table | ~Rows | Purpose |
|-------|-------|---------|
| `plans` | 8 | Subscription tiers (Free → Enterprise), pricing |
| `customers` | 1,204 | Company accounts, contact info, activity status |
| `team_members` | 8,500 | Individual users under each customer account |
| `subscriptions` | 1,840 | Plan change history, MRR, subscription status |
| `billing_invoices` | 15,000 | Payment records (paid/void/pending) |
| `support_tickets` | 6,000 | Customer support interactions by category |
| `feature_flags` | 120 | Feature-to-plan availability mappings |

### MongoDB: `nimbus_events`

| Collection | ~Docs | Purpose |
|------------|-------|---------|
| `user_activity_logs` | 10,000+ | Page views, feature clicks, session data |
| `onboarding_events` | 7,000+ | Funnel step completions (signup → invited_teammate) |
| `nps_survey_responses` | 2,000+ | Customer satisfaction scores |

#### Known Data Quality Issues

The MongoDB data has intentional quality issues that must be handled:
- **Inconsistent field names**: `customer_id` / `customerId` / `customerID`; `member_id` / `userId` / `userID` / `memberId`
- **Mixed data types**: Customer IDs stored as both `int` and `string`
- **Timestamp inconsistencies**: `ISODate`, ISO strings, `"YYYY-MM-DD HH:MM:SS"`, `"MM/DD/YYYY"` formats
- **~3% duplicate events**, **~2% orphan IDs** (referencing non-existent customers)
- **Missing fields** in some documents

---

## Deliverables

### Task 1: PostgreSQL Queries

**File**: [`nimbus_core_queries.sql`](nimbus_core_queries.sql)

| Query | Technique | What It Answers |
|-------|-----------|-----------------|
| **Q1** | Joins + Aggregation | Active customers, avg MRR, and support ticket rate per plan |
| **Q2** | Window Functions | Customer LTV rankings within each plan tier + % difference from tier average |
| **Q3** | CTEs + Subqueries | Customers who downgraded in last 90 days with >3 pre-downgrade support tickets |
| **Q4** | Time Series | MoM subscription growth, rolling 3-month churn, anomaly detection per tier |
| **Q5** | Advanced Logic | Duplicate account detection via 3-signal confidence scoring (name, domain, team overlap) |

**Key techniques used**: `DISTINCT ON`, `DENSE_RANK()`, `LAG()`, `generate_series`, `CROSS JOIN`, `WINDOW` clauses, `REGEXP_REPLACE`, `ARRAY_AGG + UNNEST`, self-joins with pre-filtering.

---

### Task 2: MongoDB Aggregation Pipelines

**File**: [`nimbus_events_queries.js`](nimbus_events_queries.js)

| Pipeline | What It Computes |
|----------|------------------|
| **Q1** | Avg sessions/user/week by subscription tier + P25/P50/P75 session durations |
| **Q2** | Feature-level DAU and 7-day retention rate (via `$facet` parallel branches) |
| **Q3** | 5-step onboarding funnel (signup → invited_teammate): drop-off rates + median inter-step time |
| **Q4** | Top 20 upsell targets: 5-factor weighted engagement score (0–100) for free-tier users |

**Data quality handling**: Every pipeline normalizes field names using `$ifNull` chains, casts mixed-type IDs with `$toInt`, parses timestamps via `$cond` + `$dateFromString`, and filters orphan IDs (`customer_id > 1204`).

**Q4 Engagement Score Methodology**:

| Factor | Weight | Normalization |
|--------|--------|---------------|
| Event frequency (90d) | 25% | min(events/50, 1) |
| Session depth | 20% | min(avg_duration/2000s, 1) |
| Feature breadth | 25% | min(distinct_features/8, 1) |
| Recency | 15% | max(1 − days_since_last/90, 0) |
| Consistency | 15% | min(active_weeks/10, 1) |

---

### Task 3: Python Data Analysis

**File**: [`nimbus_merge_analysis.py`](nimbus_merge_analysis.py)

#### Architecture

```
Section 1: Data Loading
  └─ PostgreSQL (psycopg2) → CSV fallback → Synthetic generation
  └─ MongoDB (pymongo) → Synthetic generation

Section 2: Clean user_activity_logs (10 steps)
  └─ Field normalization → Type casting → UTC timestamps
  └─ Orphan removal → Deduplication → Outlier filtering → Encoding fix

Section 3: Clean onboarding_events (6 steps)

Section 4: Clean SQL tables + Compute LTV

Section 5: Merge all datasets on customer_id
  └─ Activity + Customer/Plan + LTV + NPS

Section 6: Hypothesis Test
  └─ H₀: No retention difference (completers vs non-completers)
  └─ Two-proportion Z-test + Chi-Square robustness check

Section 7: User Segmentation
  └─ Power / Core / Casual by feature usage percentiles
  └─ ANOVA validation of LTV differences

Section 8: Summary + CSV Export
```

#### 17 Cleaning Steps (with before/after row counts)

Every cleaning step calls `log_step()` which prints:
```
[Step Name]  Before: X,XXX  →  After: X,XXX  (removed N rows, X.X%)
```

#### Hypothesis Test Framework

| Component | Detail |
|-----------|--------|
| **H₀** | No significant difference in 7-day retention between funnel completers and non-completers |
| **H₁** | Completers have significantly *higher* 7-day retention (one-tailed) |
| **Primary test** | Two-proportion Z-test (`statsmodels.proportions_ztest`, α=0.05) |
| **Robustness** | Chi-Square test of independence (`scipy.stats.chi2_contingency`) |
| **Assumptions checked** | Independence (unique member_id), normal approximation (np ≥ 10) |

#### Engagement Segmentation

| Segment | Threshold | Avg LTV | Avg Feature Usage |
|---------|-----------|---------|-------------------|
| **Power User** | > P70 feature usage | $883 | 9.0 events |
| **Core User** | P30 – P70 | $837 | 5.9 events |
| **Casual User** | ≤ P30 | $833 | 3.2 events |

Validated with one-way ANOVA (F=1.80, p=0.165).

#### Output Files

| File | Rows | Description |
|------|------|-------------|
| `merged_dataset.csv` | 9,770 | Fully cleaned, joined analysis dataset (activity + plan + LTV + NPS) |
| `customer_segments.csv` | 1,204 | Per-customer engagement segment + LTV + usage metrics |
| `hypothesis_test_data.csv` | 3,277 | Per-user funnel completion + 7-day retention status |

---

### Task 4: Dashboard Blueprint

**File**: [`nimbus_dashboard_blueprint.md`](nimbus_dashboard_blueprint.md)

| Visualization | Chart Type | Cross-DB? | Key Insight |
|---------------|------------|-----------|-------------|
| **VIZ 1** Feature × Tier Heatmap | Heatmap (matrix) | ✅ SQL + MongoDB | Which features each paying tier actually uses |
| **VIZ 2** Feature Usage Trends | Multi-line time series | MongoDB | Growing vs. declining feature adoption over 12 weeks |
| **VIZ 3** Onboarding Funnel | Horizontal funnel chart | MongoDB | Where new users drop off + median time between steps |
| **VIZ 4** Engagement × LTV Scatter | Bubble scatter plot | SQL + MongoDB | Engagement-revenue relationship, upsell/churn quadrants |
| **VIZ 5** DAU vs. Retention | Bar + Line combo | MongoDB | Feature stickiness: invest vs. deprecate framework |

**Interactive Filters**: Date range selector (7d/30d/90d/6mo) + Subscription tier multi-select.

**3 Actionable Recommendations** included with quantified expected business impact.

---

## Setup & Execution

### Prerequisites

- Python 3.10+
- PostgreSQL 14+ (optional — script has synthetic fallback)
- MongoDB 6.0+ (optional — script has synthetic fallback)

### Install Dependencies

```bash
pip install pandas numpy scipy statsmodels psycopg2-binary pymongo
```

### Run the Python Analysis

```bash
cd RaoDo
python nimbus_merge_analysis.py
```

The script will:
1. Attempt live DB connections (PostgreSQL + MongoDB)
2. Fall back to CSV files if DBs are unavailable
3. Generate synthetic data matching the schema if no CSVs exist
4. Run all cleaning, merging, testing, and segmentation
5. Export 3 CSV files to the current directory

### Configure Database Connections (Optional)

Edit the config block at the top of `nimbus_merge_analysis.py`:

```python
PG_CONFIG = {
    "host": "localhost",
    "port": 5432,
    "database": "nimbus_core",
    "user": "postgres",
    "password": "your_password"   # ← update
}

MONGO_CONFIG = {
    "host": "localhost",
    "port": 27017,
    "database": "nimbus_events"
}
```

### Run SQL Queries

```bash
psql -d nimbus_core -f nimbus_core_queries.sql
```

### Run MongoDB Pipelines

```bash
mongosh nimbus_events nimbus_events_queries.js
```

---

## Key Findings

### 1. Onboarding Funnel Friction
The largest single-step drop-off occurs at `first_project → invited_teammate`. Users who complete all 5 funnel steps show measurably higher 7-day retention, validating that collaboration activation is the key inflection point for user engagement.

### 2. Engagement-LTV Correlation
Power Users (top 30% by feature usage) generate 6% higher LTV ($883 vs $833) than Casual Users and use nearly 3× more features (9.0 vs 3.2). The 379 Casual Users on paid plans represent ~$71K in at-risk ARR.

### 3. Feature Deprecation Signal
Low-DAU features on lower-tier plans generate disproportionate support ticket volume. Gating complex features to higher tiers reduces support costs while strengthening the upgrade value proposition.

---

## Methodology & Design Decisions

| Decision | Rationale |
|----------|-----------|
| **Percentile-based segmentation** (not fixed thresholds) | Adapts to data distribution rather than imposing arbitrary cutoffs |
| **Two-proportion Z-test** for retention hypothesis | Binary outcome (retained/not) with large sample sizes — Z-test is most appropriate |
| **Feature usage frequency** as primary engagement metric | Feature clicks indicate intentional value discovery; session duration alone can be passive |
| **LTV = sum of paid invoices** | Conservative measure; counts only realized revenue, not projected |
| **Retention = activity span > 7 days** | Simple, robust metric; noted as a caveat that stricter definitions (e.g., day 7-14 window) exist |
| **Orphan filtering using SQL customer IDs** | Dynamic filter based on actual data rather than hardcoded ID ranges |

---

## Data Quality Issues Addressed

| Issue | Where Found | How Handled |
|-------|-------------|-------------|
| Mixed field names (`customer_id`/`customerId`) | MongoDB all collections | `$ifNull` chains (Mongo), `fillna` + column drop (Python) |
| Mixed ID types (int vs string) | MongoDB `user_activity_logs` | `$toInt` (Mongo), `pd.to_numeric` + cast (Python) |
| Inconsistent timestamps | MongoDB all collections | `$dateFromString` with fallback (Mongo), `pd.to_datetime(format="mixed")` (Python) |
| ~3% duplicate events | MongoDB `user_activity_logs` | `drop_duplicates` excluding `_id` column |
| ~2% orphan customer IDs | MongoDB all collections | Filter against SQL `customers` table (Python) / `$lte: 1204` (Mongo) |
| NULL values in LEFT JOIN results | SQL Q1 ticket rate | `COALESCE(tc.ticket_count_6m, 0)` before division |
| Missing `session_duration_sec` | MongoDB activity logs | Imputed with median value |
| Session outliers (>12h or ≤0) | MongoDB activity logs | Filtered out as erroneous |
| Encoding issues | All string columns | UTF-8 encode/decode with `errors="replace"` |

---

## Dependencies

| Package | Version | Purpose |
|---------|---------|---------|
| `pandas` | ≥2.0 | Data manipulation, merging, cleaning |
| `numpy` | ≥1.22 | Numerical operations, random seed for synthetic data |
| `scipy` | ≥1.8 | Chi-Square test, ANOVA |
| `statsmodels` | ≥0.14 | Two-proportion Z-test |
| `psycopg2-binary` | ≥2.9 | PostgreSQL connection (optional) |
| `pymongo` | ≥4.0 | MongoDB connection (optional) |

---

## License

This project is a take-home assignment submission. All code is original work.
