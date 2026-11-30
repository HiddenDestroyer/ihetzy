// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// ILLUSTRATIVE vol-edge model: synthetic round numbers, NOT fitted to any data. It exists so the strategy, its replay
// and its tests have something to run; it has no predictive value. Fit your own model on your own data before using
// vol-edge for anything (see docs/RESEARCH-PROCESS.md), and treat a changed model as a new rule.
//   Shape: HAR forecasts of mean variance per second (bp^2/s) over the next 60 / 300 / 900 / 1800 s from completed
//   one-minute returns: per coin and horizon either 'positive_mean_HAR' (level features rv1 rv5 rv30 rv120 jump
//   hour_00..hour_23, no intercept) or 'log_HAR' (1, log rv1, log rv5, log rv30, log rv120, jump excess,
//   hour_01..hour_23), times the mean-variance smear. Here every coin gets the same made-up coefficients
//   (0.4 / 0.3 / 0.2 / 0.1 on rv1 / rv5 / rv30 / rv120, 0.1 on the jump term, flat hour terms), scale 1 for every coin,
//   and the illustrative decision thresholds ratio 1.5 and edge 5 c.
// VOL_EDGE_MODEL_SHA256 is the sha256 of JSON.stringify(VOL_EDGE_MODEL) (test/sm/vol-edge.test.ts checks it), an
// identity label for this exact model.
export interface HarModel { family: 'positive_mean_HAR' | 'log_HAR'; smear: number; b: number[] }
export interface VolEdgeModel { epsilon: number; horizons: number[]; scale: Record<string, number>; ratio: number; edgeCents: number; coins: Record<string, Record<string, HarModel>> }
export const VOL_EDGE_MODEL_SHA256 = '36b970b6e755d69e53c4304929ae0774dc6ef552d87e1d54f60c2d4ed9392ee2';
export const VOL_EDGE_MODEL: VolEdgeModel = {
 "epsilon": 1e-6,
 "horizons": [60, 300, 900, 1800],
 "scale": { "BTC": 1, "ETH": 1, "SOL": 1 },
 "ratio": 1.5,
 "edgeCents": 5,
 "coins": {
  "BTC": {
   "60": { "family": "positive_mean_HAR", "smear": 1, "b": [0.4, 0.3, 0.2, 0.1, 0.1, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01] },
   "300": { "family": "positive_mean_HAR", "smear": 1, "b": [0.4, 0.3, 0.2, 0.1, 0.1, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01] },
   "900": { "family": "log_HAR", "smear": 1.2, "b": [0, 0.4, 0.3, 0.2, 0.1, 0.1, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05] },
   "1800": { "family": "log_HAR", "smear": 1.2, "b": [0, 0.4, 0.3, 0.2, 0.1, 0.1, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05] }
  },
  "ETH": {
   "60": { "family": "positive_mean_HAR", "smear": 1, "b": [0.4, 0.3, 0.2, 0.1, 0.1, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01] },
   "300": { "family": "positive_mean_HAR", "smear": 1, "b": [0.4, 0.3, 0.2, 0.1, 0.1, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01] },
   "900": { "family": "log_HAR", "smear": 1.2, "b": [0, 0.4, 0.3, 0.2, 0.1, 0.1, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05] },
   "1800": { "family": "log_HAR", "smear": 1.2, "b": [0, 0.4, 0.3, 0.2, 0.1, 0.1, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05] }
  },
  "SOL": {
   "60": { "family": "positive_mean_HAR", "smear": 1, "b": [0.4, 0.3, 0.2, 0.1, 0.1, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01] },
   "300": { "family": "positive_mean_HAR", "smear": 1, "b": [0.4, 0.3, 0.2, 0.1, 0.1, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01] },
   "900": { "family": "log_HAR", "smear": 1.2, "b": [0, 0.4, 0.3, 0.2, 0.1, 0.1, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05] },
   "1800": { "family": "log_HAR", "smear": 1.2, "b": [0, 0.4, 0.3, 0.2, 0.1, 0.1, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05] }
  }
 }
};
