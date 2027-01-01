# OFI Monthly Retrain Gate Report
- **Run at:** 2027-01-01T13:24:12Z
- **Status:** `kept_live` (promoted=False)
- **Reason:** Kept ofi-v2.lr-only.cand-20251017: candidate ofi-v2.monthly.202701011325 did not pass strict gate (ll_ok=False, br_ok=False, any_better=False, ece_ok=True).
- **Test window:** ['2026-11-04', '2026-12-30']
- **Live (ofi-v2.lr-only.cand-20251017):** logloss=1.00916, brier=0.60369, ece=0.02663 (n=1886)
- **Candidate (ofi-v2.monthly.202701011325):** logloss=1.01063, brier=0.60473, ece=0.0253 (n=1886)
- **Rollback command:** `python -m ofi_ml.rollback_model --previous --apply`
