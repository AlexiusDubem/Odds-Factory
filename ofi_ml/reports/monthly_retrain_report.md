# OFI Monthly Retrain Gate Report
- **Run at:** 2026-12-31T09:57:48Z
- **Status:** `kept_live` (promoted=False)
- **Reason:** Kept ofi-v2.lr-only.cand-20251017: candidate ofi-v2.monthly.202612310958 did not pass strict gate (ll_ok=False, br_ok=False, any_better=False, ece_ok=True).
- **Test window:** ['2026-11-02', '2026-12-28']
- **Live (ofi-v2.lr-only.cand-20251017):** logloss=1.00641, brier=0.60181, ece=0.02098 (n=1877)
- **Candidate (ofi-v2.monthly.202612310958):** logloss=1.00753, brier=0.60261, ece=0.01913 (n=1877)
- **Rollback command:** `python -m ofi_ml.rollback_model --previous --apply`
