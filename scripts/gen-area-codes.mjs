// Regenerates src/data/nanp-area-codes.json from two MIT-licensed datasets
// (npm "areacodes" by BlueRival Software, npm "us-area-codes" by mmcbride1007).
// Usage: node scripts/gen-area-codes.mjs <areacodes data.json> <us-area-codes codes.json>
import { readFileSync, writeFileSync } from "node:fs";

const [a, b] = process.argv.slice(2);
const detailed = JSON.parse(readFileSync(a, "utf8"));
const names = JSON.parse(readFileSync(b, "utf8"));

const STATE_TZ = {
  AL: "America/Chicago", AK: "America/Anchorage", AZ: "America/Phoenix", AR: "America/Chicago", CA: "America/Los_Angeles",
  CO: "America/Denver", CT: "America/New_York", DE: "America/New_York", DC: "America/New_York", FL: "America/New_York",
  GA: "America/New_York", HI: "Pacific/Honolulu", ID: "America/Boise", IL: "America/Chicago", IN: "America/Indiana/Indianapolis",
  IA: "America/Chicago", KS: "America/Chicago", KY: "America/New_York", LA: "America/Chicago", ME: "America/New_York",
  MD: "America/New_York", MA: "America/New_York", MI: "America/Detroit", MN: "America/Chicago", MS: "America/Chicago",
  MO: "America/Chicago", MT: "America/Denver", NE: "America/Chicago", NV: "America/Los_Angeles", NH: "America/New_York",
  NJ: "America/New_York", NM: "America/Denver", NY: "America/New_York", NC: "America/New_York", ND: "America/Chicago",
  OH: "America/New_York", OK: "America/Chicago", OR: "America/Los_Angeles", PA: "America/New_York", RI: "America/New_York",
  SC: "America/New_York", SD: "America/Chicago", TN: "America/Chicago", TX: "America/Chicago", UT: "America/Denver",
  VT: "America/New_York", VA: "America/New_York", WA: "America/Los_Angeles", WV: "America/New_York", WI: "America/Chicago",
  WY: "America/Denver", PR: "America/Puerto_Rico", VI: "America/St_Thomas", GU: "Pacific/Guam", AS: "Pacific/Pago_Pago",
  MP: "Pacific/Saipan",
  // Canada
  AB: "America/Edmonton", BC: "America/Vancouver", MB: "America/Winnipeg", NB: "America/Moncton", NL: "America/St_Johns",
  NS: "America/Halifax", NT: "America/Yellowknife", NU: "America/Iqaluit", ON: "America/Toronto", PE: "America/Halifax",
  QC: "America/Toronto", SK: "America/Regina", YT: "America/Whitehorse",
};
// Area codes whose zone differs from their state's main zone.
const OVERRIDES = {
  "915": "America/Denver", "850": "America/Chicago", "448": "America/Chicago", "219": "America/Chicago",
  "270": "America/Chicago", "364": "America/Chicago", "423": "America/New_York", "865": "America/New_York",
  "308": "America/Chicago", "906": "America/Detroit", "541": "America/Los_Angeles", "458": "America/Los_Angeles",
  "807": "America/Toronto",
};
const NAME_TO_CODE = {
  Alabama: "AL", Alaska: "AK", Arizona: "AZ", Arkansas: "AR", California: "CA", Colorado: "CO", Connecticut: "CT",
  Delaware: "DE", "District of Columbia": "DC", "District Of Columbia": "DC", Florida: "FL", Georgia: "GA", Hawaii: "HI",
  Idaho: "ID", Illinois: "IL", Indiana: "IN", Iowa: "IA", Kansas: "KS", Kentucky: "KY", Louisiana: "LA", Maine: "ME",
  Maryland: "MD", Massachusetts: "MA", Michigan: "MI", Minnesota: "MN", Mississippi: "MS", Missouri: "MO", Montana: "MT",
  Nebraska: "NE", Nevada: "NV", "New Hampshire": "NH", "New Jersey": "NJ", "New Mexico": "NM", "New York": "NY",
  "North Carolina": "NC", "North Dakota": "ND", Ohio: "OH", Oklahoma: "OK", Oregon: "OR", Pennsylvania: "PA",
  "Rhode Island": "RI", "South Carolina": "SC", "South Dakota": "SD", Tennessee: "TN", Texas: "TX", Utah: "UT",
  Vermont: "VT", Virginia: "VA", Washington: "WA", "West Virginia": "WV", Wisconsin: "WI", Wyoming: "WY",
  "Puerto Rico": "PR", Alberta: "AB", "British Columbia": "BC", Manitoba: "MB", "New Brunswick": "NB",
  "Newfoundland and Labrador": "NL", Newfoundland: "NL", "Nova Scotia": "NS", Ontario: "ON", "Prince Edward Island": "PE",
  Quebec: "QC", Saskatchewan: "SK", Yukon: "YT", "Northwest Territories": "NT", Nunavut: "NU",
};

const out = {};
for (const code of new Set([...Object.keys(detailed), ...Object.keys(names)])) {
  if (!/^\d{3}$/.test(code)) continue;
  const d = detailed[code];
  const stateName = d?.state ?? names[code];
  const st = d?.stateCode ?? NAME_TO_CODE[stateName];
  if (!st) continue;
  const tz = OVERRIDES[code] ?? STATE_TZ[st];
  if (!tz) continue;
  out[code] = [st, stateName.replace(/ Of /, " of "), d?.city ?? "", tz];
}
writeFileSync("src/data/nanp-area-codes.json", JSON.stringify(out));
console.log(`wrote ${Object.keys(out).length} area codes`);
