// marketplace-constants.ts
// Shared character-limit constants for marketplace text inputs.
// WHY (2026-12 hygiene): the review-body limit (REVIEW_TEXT_MAX) and its
// RatingSubmitModal were removed; only the report-reason limit is still used.

/** Maximum characters for a report reason textarea (ReportReviewButton). */
export const REPORT_REASON_MAX = 300;
