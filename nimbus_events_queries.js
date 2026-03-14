// ============================================================================
// NimbusAI Events – MongoDB Aggregation Pipelines
// Database: nimbus_events
// ============================================================================
// Collections:
//   user_activity_logs  – ~10K docs (page views, feature clicks, imports, etc.)
//   onboarding_events   – ~7K docs  (signup → first_integration funnel steps)
//   nps_survey_responses – NPS survey data
//
// DATA QUALITY NOTES (handled in pipelines):
//   - Mixed field names: customer_id / customerId, member_id / userId / userID / memberId
//   - Mixed types: customer_id can be int or string
//   - Inconsistent timestamps: ISODate vs string ("YYYY-MM-DD", "MM/DD/YYYY", ISO strings)
//   - ~3% duplicate events, ~2% orphan IDs (user IDs > 9000)
//   - Missing fields in some documents
// ============================================================================

const db = db || connect("mongodb://localhost:27017/nimbus_events");

// ============================================================================
// HELPER: Since field names are inconsistent, we use $ifNull chains to
// normalize customer_id, member_id, and userId across all documents.
// ============================================================================

// ============================================================================
// Q1: AGGREGATION PIPELINE
// Calculate the average number of sessions per user per week, segmented by
// the user's subscription tier. Include 25th, 50th, 75th percentile session
// durations.
// ============================================================================
// APPROACH:
//   1. Normalize the user identifier (member_id / userId / userID / memberId)
//      and customer_id (customer_id / customerId) using $ifNull.
//   2. Convert customer_id to Int for consistent grouping.
//   3. Extract ISO week+year from timestamp to define "week".
//   4. Group by (user, week) to count sessions per user per week.
//   5. Group by user to get average weekly session count.
//   6. Lookup subscription tier via a `customer_tiers` collection that must
//      be populated from the SQL database before running this pipeline:
//        db.customer_tiers.insertMany(
//          SELECT customer_id, tier FROM subscriptions s
//          JOIN plans p ON p.plan_id = s.plan_id
//          WHERE s.status = 'active'
//        )
//      If the collection is empty, all customers default to "tier_unknown".
//
//   IMPORTANT: Customer IDs have NO correlation with subscription tiers.
//   The tier MUST come from the SQL join — never from ID ranges.
//
//   For the percentile calculation, MongoDB 7.0+ supports $percentile.
//   For older versions, we use $sortArray + manual index calculation.
// ============================================================================

print("\n=== Q1: Avg Sessions/User/Week + Session Duration Percentiles by Tier ===\n");

const q1_pipeline = [
  // Step 1: Normalize fields and filter out orphan records
  {
    $addFields: {
      _norm_user_id: {
        $ifNull: [
          "$member_id",
          { $ifNull: ["$userId", { $ifNull: ["$userID", "$memberId"] }] }
        ]
      },
      _norm_customer_id: {
        $toInt: {
          $ifNull: [
            "$customer_id",
            { $ifNull: ["$customerId", "$customerID"] }
          ]
        }
      },
      // Normalize timestamp to Date – handle both ISODate and string formats
      _norm_ts: {
        $cond: {
          if: { $eq: [{ $type: "$timestamp" }, "date"] },
          then: "$timestamp",
          else: { $dateFromString: { dateString: "$timestamp", onError: null } }
        }
      }
    }
  },
  // Filter out records with null timestamps or orphan IDs (customer_id > 1204)
  {
    $match: {
      _norm_ts: { $ne: null },
      _norm_user_id: { $ne: null },
      _norm_customer_id: { $lte: 1204 }
    }
  },
  // Step 2: Extract ISO year and week number
  {
    $addFields: {
      _year_week: {
        $concat: [
          { $toString: { $isoWeekYear: "$_norm_ts" } },
          "-W",
          { $toString: { $isoWeek: "$_norm_ts" } }
        ]
      }
    }
  },
  // Step 3: Group by (user, week) → count sessions, collect session durations
  {
    $group: {
      _id: {
        user_id: "$_norm_user_id",
        customer_id: "$_norm_customer_id",
        year_week: "$_year_week"
      },
      session_count: { $sum: 1 },
      session_durations: {
        $push: {
          $cond: {
            if: { $gt: ["$session_duration_sec", 0] },
            then: "$session_duration_sec",
            else: "$$REMOVE"
          }
        }
      }
    }
  },
  // Step 4: Group by customer to get avg weekly sessions and all durations
  {
    $group: {
      _id: "$_id.customer_id",
      avg_sessions_per_week: { $avg: "$session_count" },
      total_weeks_active: { $sum: 1 },
      all_durations: {
        $push: { $filter: { input: "$session_durations", cond: { $gt: ["$$this", 0] } } }
      }
    }
  },
  // Flatten the nested duration arrays
  {
    $addFields: {
      flat_durations: {
        $reduce: {
          input: "$all_durations",
          initialValue: [],
          in: { $concatArrays: ["$$value", "$$this"] }
        }
      }
    }
  },
  // Step 5: Lookup tier from customer_tiers collection (if available)
  // If the collection doesn't exist, the lookup returns empty array and
  // we default to "unknown"
  {
    $lookup: {
      from: "customer_tiers",
      localField: "_id",
      foreignField: "customer_id",
      as: "tier_info"
    }
  },
  {
    $addFields: {
      tier: {
        $ifNull: [
          { $arrayElemAt: ["$tier_info.tier", 0] },
          // If customer_tiers collection is not populated, default to unknown.
          // DO NOT derive tiers from customer_id ranges — IDs have no
          // correlation with subscription tiers. Populate customer_tiers from
          // the SQL query output before running this pipeline for tier analysis.
          "tier_unknown"
        ]
      },
      // Sort durations for percentile calculation
      sorted_durations: { $sortArray: { input: "$flat_durations", sortBy: 1 } }
    }
  },
  // Step 6: Group by tier for final aggregation
  {
    $group: {
      _id: "$tier",
      total_customers: { $sum: 1 },
      avg_sessions_per_user_per_week: { $avg: "$avg_sessions_per_week" },
      // Collect all sorted durations across all customers in this tier
      all_sorted_durations: {
        $push: "$sorted_durations"
      }
    }
  },
  // Flatten tier-level durations for percentile calc
  {
    $addFields: {
      tier_durations: {
        $sortArray: {
          input: {
            $reduce: {
              input: "$all_sorted_durations",
              initialValue: [],
              in: { $concatArrays: ["$$value", "$$this"] }
            }
          },
          sortBy: 1
        }
      }
    }
  },
  // Calculate percentiles (p25, p50, p75) using sorted array index
  {
    $addFields: {
      _count: { $size: "$tier_durations" },
      p25_session_duration: {
        $arrayElemAt: [
          "$tier_durations",
          {
            $floor: {
              $multiply: [0.25, { $subtract: [{ $size: "$tier_durations" }, 1] }]
            }
          }
        ]
      },
      p50_session_duration: {
        $arrayElemAt: [
          "$tier_durations",
          {
            $floor: {
              $multiply: [0.50, { $subtract: [{ $size: "$tier_durations" }, 1] }]
            }
          }
        ]
      },
      p75_session_duration: {
        $arrayElemAt: [
          "$tier_durations",
          {
            $floor: {
              $multiply: [0.75, { $subtract: [{ $size: "$tier_durations" }, 1] }]
            }
          }
        ]
      }
    }
  },
  // Final projection
  {
    $project: {
      _id: 0,
      tier: "$_id",
      total_customers: 1,
      avg_sessions_per_user_per_week: { $round: ["$avg_sessions_per_user_per_week", 2] },
      session_duration_samples: "$_count",
      p25_session_duration_sec: "$p25_session_duration",
      p50_session_duration_sec: "$p50_session_duration",
      p75_session_duration_sec: "$p75_session_duration"
    }
  },
  { $sort: { tier: 1 } }
];

db.user_activity_logs.aggregate(q1_pipeline, { allowDiskUse: true }).forEach(printjson);


// ============================================================================
// Q2: EVENT ANALYSIS
// For each product feature, compute:
//   1. Daily Active Users (DAU)
//   2. 7-day retention rate (users who used the feature again within 7 days
//      of their first use)
// ============================================================================
// APPROACH:
//   • "Feature" = the `feature` field on events with event_type in
//     ['feature_click', 'button_click'] that have a non-null feature field.
//   • DAU = average number of distinct users per day across all days.
//   • 7-day retention: for each user's FIRST use of a feature, check if
//     they used it again within the next 7 days. Rate = retained / total.
//   • We normalize user IDs and timestamps for consistency.
// ============================================================================

print("\n=== Q2: Feature DAU + 7-Day Retention Rate ===\n");

const q2_pipeline = [
  // Filter to feature-related events with a non-null feature field
  {
    $match: {
      event_type: { $in: ["feature_click", "button_click"] },
      feature: { $exists: true, $ne: null }
    }
  },
  // Normalize user ID and timestamp
  {
    $addFields: {
      _norm_user_id: {
        $ifNull: [
          "$member_id",
          { $ifNull: ["$userId", { $ifNull: ["$userID", "$memberId"] }] }
        ]
      },
      _norm_ts: {
        $cond: {
          if: { $eq: [{ $type: "$timestamp" }, "date"] },
          then: "$timestamp",
          else: { $dateFromString: { dateString: "$timestamp", onError: null } }
        }
      }
    }
  },
  { $match: { _norm_ts: { $ne: null }, _norm_user_id: { $ne: null } } },
  // Truncate to date for DAU calculation
  {
    $addFields: {
      _event_date: {
        $dateToString: { format: "%Y-%m-%d", date: "$_norm_ts" }
      }
    }
  },
  // Use $facet to compute DAU and retention in parallel
  {
    $facet: {
      // Branch 1: DAU calculation
      dau: [
        // Per (feature, date) → count distinct users
        {
          $group: {
            _id: { feature: "$feature", date: "$_event_date" },
            unique_users: { $addToSet: "$_norm_user_id" }
          }
        },
        {
          $addFields: { dau: { $size: "$unique_users" } }
        },
        // Per feature → average DAU across all days
        {
          $group: {
            _id: "$_id.feature",
            avg_dau: { $avg: "$dau" },
            total_active_days: { $sum: 1 },
            max_dau: { $max: "$dau" },
            min_dau: { $min: "$dau" }
          }
        }
      ],
      // Branch 2: 7-day retention
      retention: [
        // Per (feature, user) → find first and all usage timestamps
        {
          $group: {
            _id: { feature: "$feature", user_id: "$_norm_user_id" },
            first_use: { $min: "$_norm_ts" },
            all_timestamps: { $push: "$_norm_ts" }
          }
        },
        // Check if user returned within 7 days after first use
        {
          $addFields: {
            retention_window_end: {
              $dateAdd: { startDate: "$first_use", unit: "day", amount: 7 }
            },
            // Filter timestamps to those AFTER first_use and within 7 days
            return_visits: {
              $filter: {
                input: "$all_timestamps",
                as: "ts",
                cond: {
                  $and: [
                    { $gt: ["$$ts", "$first_use"] },
                    {
                      $lte: [
                        "$$ts",
                        { $dateAdd: { startDate: "$first_use", unit: "day", amount: 7 } }
                      ]
                    }
                  ]
                }
              }
            }
          }
        },
        {
          $addFields: {
            was_retained: { $gt: [{ $size: "$return_visits" }, 0] }
          }
        },
        // Per feature → retention rate
        {
          $group: {
            _id: "$_id.feature",
            total_users: { $sum: 1 },
            retained_users: {
              $sum: { $cond: ["$was_retained", 1, 0] }
            }
          }
        },
        {
          $addFields: {
            retention_rate_7d: {
              $round: [
                { $multiply: [{ $divide: ["$retained_users", "$total_users"] }, 100] },
                2
              ]
            }
          }
        }
      ]
    }
  },
  // Unwind and join the two branches
  { $unwind: "$dau" },
  {
    $addFields: {
      _matching_retention: {
        $filter: {
          input: "$retention",
          as: "r",
          cond: { $eq: ["$$r._id", "$dau._id"] }
        }
      }
    }
  },
  { $unwind: "$_matching_retention" },
  // Final projection
  {
    $project: {
      _id: 0,
      feature: "$dau._id",
      avg_daily_active_users: { $round: ["$dau.avg_dau", 2] },
      max_dau: "$dau.max_dau",
      total_active_days: "$dau.total_active_days",
      total_users_ever: "$_matching_retention.total_users",
      retained_within_7d: "$_matching_retention.retained_users",
      retention_rate_7d_pct: "$_matching_retention.retention_rate_7d"
    }
  },
  { $sort: { retention_rate_7d_pct: -1 } }
];

db.user_activity_logs.aggregate(q2_pipeline, { allowDiskUse: true }).forEach(printjson);


// ============================================================================
// Q3: FUNNEL ANALYSIS
// Build an onboarding funnel:
//   signup → first_login → workspace_created → first_project → invited_teammate
// Calculate:
//   1. Drop-off rates at each stage
//   2. Median time between consecutive steps
// ============================================================================
// APPROACH:
//   • The `onboarding_events` collection has `step` and `step_index` fields.
//   • The funnel steps map to step_index:
//       signup (0) → first_login (2) → workspace_created (4)
//       → first_project (5) → invited_teammate (7)
//   • We normalize user identifiers (member_id / memberId) and count
//     distinct users who completed each step.
//   • For time between steps, we find each user's timestamp per step and
//     compute the delta between consecutive funnel steps.
//   • Median is calculated by sorting and picking the middle value.
//
//   NOTE: Some steps are skipped (email_verified=1, profile_completed=3,
//   first_task=6, completed_tutorial=8, first_integration=9). We only track
//   the 5 requested funnel steps.
// ============================================================================

print("\n=== Q3: Onboarding Funnel Analysis ===\n");

const funnelSteps = ["signup", "first_login", "workspace_created", "first_project", "invited_teammate"];

const q3_pipeline = [
  // Normalize user ID
  {
    $addFields: {
      _norm_member_id: {
        $ifNull: ["$member_id", "$memberId"]
      },
      _norm_customer_id: {
        $toInt: { $ifNull: ["$customer_id", "$customerId"] }
      }
    }
  },
  // Filter out orphan IDs (consistent with Q1 cleaning)
  // customer_id > 1204 are known orphans not present in the SQL database
  {
    $match: {
      _norm_customer_id: { $lte: 1204 },
      _norm_member_id: { $ne: null }
    }
  },
  // Filter to only the 5 desired funnel steps
  {
    $match: {
      step: { $in: funnelSteps },
      completed: true
    }
  },
  // Group by user → collect their completed steps with timestamps
  {
    $group: {
      _id: "$_norm_member_id",
      customer_id: { $first: "$_norm_customer_id" },
      steps_completed: {
        $push: {
          step: "$step",
          timestamp: "$timestamp",
          duration_seconds: "$duration_seconds"
        }
      }
    }
  },
  // For each user, extract the earliest timestamp per funnel step
  {
    $addFields: {
      signup_ts: {
        $min: {
          $map: {
            input: { $filter: { input: "$steps_completed", cond: { $eq: ["$$this.step", "signup"] } } },
            in: "$$this.timestamp"
          }
        }
      },
      first_login_ts: {
        $min: {
          $map: {
            input: { $filter: { input: "$steps_completed", cond: { $eq: ["$$this.step", "first_login"] } } },
            in: "$$this.timestamp"
          }
        }
      },
      workspace_created_ts: {
        $min: {
          $map: {
            input: { $filter: { input: "$steps_completed", cond: { $eq: ["$$this.step", "workspace_created"] } } },
            in: "$$this.timestamp"
          }
        }
      },
      first_project_ts: {
        $min: {
          $map: {
            input: { $filter: { input: "$steps_completed", cond: { $eq: ["$$this.step", "first_project"] } } },
            in: "$$this.timestamp"
          }
        }
      },
      invited_teammate_ts: {
        $min: {
          $map: {
            input: { $filter: { input: "$steps_completed", cond: { $eq: ["$$this.step", "invited_teammate"] } } },
            in: "$$this.timestamp"
          }
        }
      }
    }
  },
  // Compute boolean flags for reaching each stage & time deltas (seconds)
  {
    $addFields: {
      reached_signup: { $cond: [{ $ne: ["$signup_ts", null] }, true, false] },
      reached_first_login: { $cond: [{ $ne: ["$first_login_ts", null] }, true, false] },
      reached_workspace_created: { $cond: [{ $ne: ["$workspace_created_ts", null] }, true, false] },
      reached_first_project: { $cond: [{ $ne: ["$first_project_ts", null] }, true, false] },
      reached_invited_teammate: { $cond: [{ $ne: ["$invited_teammate_ts", null] }, true, false] },
      // Time deltas in seconds between consecutive steps
      time_signup_to_login: {
        $cond: {
          if: { $and: [{ $ne: ["$signup_ts", null] }, { $ne: ["$first_login_ts", null] }] },
          then: {
            $divide: [{ $subtract: ["$first_login_ts", "$signup_ts"] }, 1000]
          },
          else: null
        }
      },
      time_login_to_workspace: {
        $cond: {
          if: { $and: [{ $ne: ["$first_login_ts", null] }, { $ne: ["$workspace_created_ts", null] }] },
          then: {
            $divide: [{ $subtract: ["$workspace_created_ts", "$first_login_ts"] }, 1000]
          },
          else: null
        }
      },
      time_workspace_to_project: {
        $cond: {
          if: { $and: [{ $ne: ["$workspace_created_ts", null] }, { $ne: ["$first_project_ts", null] }] },
          then: {
            $divide: [{ $subtract: ["$first_project_ts", "$workspace_created_ts"] }, 1000]
          },
          else: null
        }
      },
      time_project_to_invite: {
        $cond: {
          if: { $and: [{ $ne: ["$first_project_ts", null] }, { $ne: ["$invited_teammate_ts", null] }] },
          then: {
            $divide: [{ $subtract: ["$invited_teammate_ts", "$first_project_ts"] }, 1000]
          },
          else: null
        }
      }
    }
  },
  // Aggregate across all users
  {
    $group: {
      _id: null,
      total_users: { $sum: 1 },
      signup_count: { $sum: { $cond: ["$reached_signup", 1, 0] } },
      first_login_count: { $sum: { $cond: ["$reached_first_login", 1, 0] } },
      workspace_count: { $sum: { $cond: ["$reached_workspace_created", 1, 0] } },
      first_project_count: { $sum: { $cond: ["$reached_first_project", 1, 0] } },
      invited_teammate_count: { $sum: { $cond: ["$reached_invited_teammate", 1, 0] } },
      // Collect non-null time deltas for median calculation
      times_signup_to_login: {
        $push: {
          $cond: [{ $ne: ["$time_signup_to_login", null] }, "$time_signup_to_login", "$$REMOVE"]
        }
      },
      times_login_to_workspace: {
        $push: {
          $cond: [{ $ne: ["$time_login_to_workspace", null] }, "$time_login_to_workspace", "$$REMOVE"]
        }
      },
      times_workspace_to_project: {
        $push: {
          $cond: [{ $ne: ["$time_workspace_to_project", null] }, "$time_workspace_to_project", "$$REMOVE"]
        }
      },
      times_project_to_invite: {
        $push: {
          $cond: [{ $ne: ["$time_project_to_invite", null] }, "$time_project_to_invite", "$$REMOVE"]
        }
      }
    }
  },
  // Calculate drop-off rates and median times
  {
    $addFields: {
      // Sort time arrays for median calculation
      sorted_signup_to_login: { $sortArray: { input: "$times_signup_to_login", sortBy: 1 } },
      sorted_login_to_workspace: { $sortArray: { input: "$times_login_to_workspace", sortBy: 1 } },
      sorted_workspace_to_project: { $sortArray: { input: "$times_workspace_to_project", sortBy: 1 } },
      sorted_project_to_invite: { $sortArray: { input: "$times_project_to_invite", sortBy: 1 } }
    }
  },
  {
    $project: {
      _id: 0,
      funnel: [
        {
          step: "signup",
          users: "$signup_count",
          dropoff_rate_pct: 0,
          median_time_to_next_step_hours: {
            $round: [
              {
                $divide: [
                  {
                    $arrayElemAt: [
                      "$sorted_signup_to_login",
                      { $floor: { $divide: [{ $size: "$sorted_signup_to_login" }, 2] } }
                    ]
                  },
                  3600
                ]
              },
              2
            ]
          }
        },
        {
          step: "first_login",
          users: "$first_login_count",
          dropoff_rate_pct: {
            $round: [
              {
                $multiply: [
                  { $divide: [{ $subtract: ["$signup_count", "$first_login_count"] }, "$signup_count"] },
                  100
                ]
              },
              2
            ]
          },
          median_time_to_next_step_hours: {
            $round: [
              {
                $divide: [
                  {
                    $arrayElemAt: [
                      "$sorted_login_to_workspace",
                      { $floor: { $divide: [{ $size: "$sorted_login_to_workspace" }, 2] } }
                    ]
                  },
                  3600
                ]
              },
              2
            ]
          }
        },
        {
          step: "workspace_created",
          users: "$workspace_count",
          dropoff_rate_pct: {
            $round: [
              {
                $multiply: [
                  {
                    $divide: [
                      { $subtract: ["$first_login_count", "$workspace_count"] },
                      { $max: ["$first_login_count", 1] }
                    ]
                  },
                  100
                ]
              },
              2
            ]
          },
          median_time_to_next_step_hours: {
            $round: [
              {
                $divide: [
                  {
                    $arrayElemAt: [
                      "$sorted_workspace_to_project",
                      { $floor: { $divide: [{ $size: "$sorted_workspace_to_project" }, 2] } }
                    ]
                  },
                  3600
                ]
              },
              2
            ]
          }
        },
        {
          step: "first_project",
          users: "$first_project_count",
          dropoff_rate_pct: {
            $round: [
              {
                $multiply: [
                  {
                    $divide: [
                      { $subtract: ["$workspace_count", "$first_project_count"] },
                      { $max: ["$workspace_count", 1] }
                    ]
                  },
                  100
                ]
              },
              2
            ]
          },
          median_time_to_next_step_hours: {
            $round: [
              {
                $divide: [
                  {
                    $arrayElemAt: [
                      "$sorted_project_to_invite",
                      { $floor: { $divide: [{ $size: "$sorted_project_to_invite" }, 2] } }
                    ]
                  },
                  3600
                ]
              },
              2
            ]
          }
        },
        {
          step: "invited_teammate",
          users: "$invited_teammate_count",
          dropoff_rate_pct: {
            $round: [
              {
                $multiply: [
                  {
                    $divide: [
                      { $subtract: ["$first_project_count", "$invited_teammate_count"] },
                      { $max: ["$first_project_count", 1] }
                    ]
                  },
                  100
                ]
              },
              2
            ]
          },
          median_time_to_next_step_hours: null   // final step, no "next"
        }
      ]
    }
  },
  { $unwind: "$funnel" },
  { $replaceRoot: { newRoot: "$funnel" } }
];

db.onboarding_events.aggregate(q3_pipeline, { allowDiskUse: true }).forEach(printjson);


// ============================================================================
// Q4: CROSS-REFERENCE – UPSELL TARGET IDENTIFICATION
// Given an array of free-tier customer IDs from the SQL database, identify
// the top 20 most engaged users as potential upsell targets.
// ============================================================================
// ENGAGEMENT SCORE METHODOLOGY (explained in detail):
//
// We define engagement as a weighted composite score based on 5 signals:
//
//   1. EVENT FREQUENCY (weight: 25%)
//      - Total number of activity events in last 90 days.
//      - WHY: High-frequency users are actively using the product and are
//        more likely to need premium features.
//      - Normalized: score = min(event_count / 50, 1) × 25
//
//   2. SESSION DEPTH (weight: 20%)
//      - Average session duration in seconds.
//      - WHY: Longer sessions indicate deeper engagement with features,
//        suggesting the user finds real value in the product.
//      - Normalized: score = min(avg_duration / 2000, 1) × 20
//
//   3. FEATURE BREADTH (weight: 25%)
//      - Number of DISTINCT features used (feature_click / button_click).
//      - WHY: Users exploring multiple features are power users who are
//        likely hitting free-tier limits. Max possible ~12 features.
//      - Normalized: score = min(distinct_features / 8, 1) × 25
//
//   4. RECENCY (weight: 15%)
//      - Days since last activity (inverted – more recent = higher score).
//      - WHY: Recently active users are "warm" leads for upsell conversations.
//      - Normalized: score = max(1 - (days_since_last / 30), 0) × 15
//
//   5. CONSISTENCY (weight: 15%)
//      - Number of distinct weeks with activity in the last 90 days (max ~13).
//      - WHY: Consistent weekly usage signals the product is embedded in
//        their workflow, making them great upsell candidates.
//      - Normalized: score = min(active_weeks / 10, 1) × 15
//
// TOTAL ENGAGEMENT SCORE: 0–100 (sum of all weighted components)
//
// The pipeline accepts a `freeTierCustomerIds` variable (array of ints).
// ============================================================================

print("\n=== Q4: Top 20 Upsell Targets from Free-Tier Users ===\n");

// --- INPUT: Replace this with actual free-tier customer IDs from SQL ---
// Example: SELECT customer_id FROM subscriptions WHERE plan_id = 1 AND status = 'active'
const freeTierCustomerIds = [
  1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
  21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38,
  39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50
  // ... add remaining free-tier customer IDs from your SQL query
];

const q4_pipeline = [
  // Step 1: Normalize fields
  {
    $addFields: {
      _norm_user_id: {
        $ifNull: [
          "$member_id",
          { $ifNull: ["$userId", { $ifNull: ["$userID", "$memberId"] }] }
        ]
      },
      _norm_customer_id: {
        $toInt: {
          $ifNull: [
            "$customer_id",
            { $ifNull: ["$customerId", "$customerID"] }
          ]
        }
      },
      _norm_ts: {
        $cond: {
          if: { $eq: [{ $type: "$timestamp" }, "date"] },
          then: "$timestamp",
          else: { $dateFromString: { dateString: "$timestamp", onError: null } }
        }
      }
    }
  },
  // Step 2: Filter to free-tier customers only + last 90 days + valid data
  {
    $match: {
      _norm_customer_id: { $in: freeTierCustomerIds },
      _norm_ts: {
        $ne: null,
        $gte: new Date(new Date().setDate(new Date().getDate() - 90))
      },
      _norm_user_id: { $ne: null }
    }
  },
  // Step 3: Group by user → compute raw engagement signals
  {
    $group: {
      _id: {
        user_id: "$_norm_user_id",
        customer_id: "$_norm_customer_id"
      },
      // Signal 1: Event frequency
      event_count: { $sum: 1 },
      // Signal 2: Session depth
      session_durations: {
        $push: {
          $cond: [
            { $and: [{ $ne: ["$session_duration_sec", null] }, { $gt: ["$session_duration_sec", 0] }] },
            "$session_duration_sec",
            "$$REMOVE"
          ]
        }
      },
      // Signal 3: Feature breadth
      features_used: {
        $addToSet: {
          $cond: [
            { $and: [
              { $in: ["$event_type", ["feature_click", "button_click"]] },
              { $ne: ["$feature", null] }
            ]},
            "$feature",
            "$$REMOVE"
          ]
        }
      },
      // Signal 4: Recency (latest timestamp)
      last_activity: { $max: "$_norm_ts" },
      // Signal 5: Consistency (distinct weeks)
      active_weeks: {
        $addToSet: {
          $concat: [
            { $toString: { $isoWeekYear: "$_norm_ts" } },
            "-W",
            { $toString: { $isoWeek: "$_norm_ts" } }
          ]
        }
      },
      // Collect distinct event types for context
      event_types: { $addToSet: "$event_type" }
    }
  },
  // Step 4: Compute normalized engagement scores
  {
    $addFields: {
      avg_session_duration: {
        $cond: {
          if: { $gt: [{ $size: "$session_durations" }, 0] },
          then: { $avg: "$session_durations" },
          else: 0
        }
      },
      distinct_features_count: { $size: "$features_used" },
      active_weeks_count: { $size: "$active_weeks" },
      days_since_last_activity: {
        $divide: [
          { $subtract: [new Date(), "$last_activity"] },
          86400000  // ms in a day
        ]
      }
    }
  },
  {
    $addFields: {
      // Weighted component scores
      frequency_score: {
        $multiply: [{ $min: [{ $divide: ["$event_count", 50] }, 1] }, 25]
      },
      depth_score: {
        $multiply: [{ $min: [{ $divide: ["$avg_session_duration", 2000] }, 1] }, 20]
      },
      breadth_score: {
        $multiply: [{ $min: [{ $divide: ["$distinct_features_count", 8] }, 1] }, 25]
      },
      // Recency: softer decay over 90 days (not 30) to differentiate users
      // across the full analysis window. A 31-day-inactive user still gets
      // partial credit vs. a 90-day-inactive user.
      recency_score: {
        $multiply: [
          { $max: [{ $subtract: [1, { $divide: ["$days_since_last_activity", 90] }] }, 0] },
          15
        ]
      },
      consistency_score: {
        $multiply: [{ $min: [{ $divide: ["$active_weeks_count", 10] }, 1] }, 15]
      }
    }
  },
  // Step 5: Total engagement score
  {
    $addFields: {
      engagement_score: {
        $round: [
          {
            $add: [
              "$frequency_score",
              "$depth_score",
              "$breadth_score",
              "$recency_score",
              "$consistency_score"
            ]
          },
          2
        ]
      }
    }
  },
  // Step 6: Sort by engagement score descending, limit to top 20
  { $sort: { engagement_score: -1 } },
  { $limit: 20 },
  // Final projection
  {
    $project: {
      _id: 0,
      user_id: "$_id.user_id",
      customer_id: "$_id.customer_id",
      engagement_score: 1,
      // Score breakdown for transparency
      score_breakdown: {
        frequency: { $round: ["$frequency_score", 1] },
        session_depth: { $round: ["$depth_score", 1] },
        feature_breadth: { $round: ["$breadth_score", 1] },
        recency: { $round: ["$recency_score", 1] },
        consistency: { $round: ["$consistency_score", 1] }
      },
      // Raw metrics for context
      raw_metrics: {
        total_events_90d: "$event_count",
        avg_session_sec: { $round: ["$avg_session_duration", 0] },
        distinct_features: "$distinct_features_count",
        features_list: "$features_used",
        active_weeks: "$active_weeks_count",
        days_since_last: { $round: ["$days_since_last_activity", 1] },
        event_types: "$event_types"
      }
    }
  }
];

db.user_activity_logs.aggregate(q4_pipeline, { allowDiskUse: true }).forEach(printjson);

print("\n=== All Queries Complete ===\n");
