// TPC-DS-shaped example data written by the page itself (the `@paris::examples::tpc-ds::generate` command,
// application/examples/commands.js): the 24 tables of the TPC-DS schema, a few thousand rows in all, from a seeded generator, so the
// same text every time and nothing fetched. It is not TPC's dsdgen: the values are chosen so that the conditions of the 99
// queries (their years and months, states, categories, colours, demographics, price and quantity bands) meet rows, and
// sales, returns and inventory refer to rows that exist. The answers the queries give over it are PostgreSQL's own: the
// conformance set tests/conformance/examples-tpcds-pg records them from PostgreSQL 18.6.

const EX_TYPES = { B: "BIGINT", I: "INTEGER", DT: "DATE", M: "DECIMAL(7,2)", P: "DECIMAL(5,2)", L: "DECIMAL(15,2)", S10: "VARCHAR(10)", S20: "VARCHAR(20)", S50: "VARCHAR(50)", S100: "VARCHAR(100)" };
const exCols = (spec) => spec.split(" ").map((c) => { const [name, t] = c.split(":"); return [name, EX_TYPES[t]]; });

export const TPCDS_TABLES = [
  ["date_dim", "d_date_sk:B d_date_id:S20 d_date:DT d_month_seq:B d_week_seq:B d_quarter_seq:B d_year:B d_dow:B d_moy:B d_dom:B d_qoy:B d_fy_year:B d_fy_quarter_seq:B d_fy_week_seq:B d_day_name:S10 d_quarter_name:S10 d_holiday:S10 d_weekend:S10 d_following_holiday:S10 d_first_dom:B d_last_dom:B d_same_day_ly:B d_same_day_lq:B d_current_day:S10 d_current_week:S10 d_current_month:S10 d_current_quarter:S10 d_current_year:S10"],
  ["time_dim", "t_time_sk:B t_time_id:S20 t_time:B t_hour:B t_minute:B t_second:B t_am_pm:S10 t_shift:S20 t_sub_shift:S20 t_meal_time:S20"],
  ["income_band", "ib_income_band_sk:B ib_lower_bound:B ib_upper_bound:I"],
  ["household_demographics", "hd_demo_sk:B hd_income_band_sk:B hd_buy_potential:S20 hd_dep_count:B hd_vehicle_count:I"],
  ["customer_demographics", "cd_demo_sk:B cd_gender:S10 cd_marital_status:S10 cd_education_status:S20 cd_purchase_estimate:B cd_credit_rating:S20 cd_dep_count:B cd_dep_employed_count:B cd_dep_college_count:I"],
  ["customer_address", "ca_address_sk:B ca_address_id:S20 ca_street_number:S10 ca_street_name:S50 ca_street_type:S20 ca_suite_number:S20 ca_city:S50 ca_county:S50 ca_state:S10 ca_zip:S10 ca_country:S20 ca_gmt_offset:P ca_location_type:S20"],
  ["customer", "c_customer_sk:B c_customer_id:S20 c_current_cdemo_sk:B c_current_hdemo_sk:B c_current_addr_sk:B c_first_shipto_date_sk:B c_first_sales_date_sk:B c_salutation:S10 c_first_name:S20 c_last_name:S20 c_preferred_cust_flag:S10 c_birth_day:B c_birth_month:B c_birth_year:B c_birth_country:S20 c_login:S20 c_email_address:S50 c_last_review_date_sk:I"],
  ["item", "i_item_sk:B i_item_id:S20 i_rec_start_date:DT i_rec_end_date:DT i_item_desc:S100 i_current_price:M i_wholesale_cost:M i_brand_id:B i_brand:S50 i_class_id:B i_class:S50 i_category_id:B i_category:S50 i_manufact_id:B i_manufact:S50 i_size:S20 i_formulation:S20 i_color:S20 i_units:S10 i_container:S10 i_manager_id:B i_product_name:S50"],
  ["store", "s_store_sk:B s_store_id:S20 s_rec_start_date:DT s_rec_end_date:DT s_closed_date_sk:B s_store_name:S50 s_number_employees:B s_floor_space:B s_hours:S20 s_manager:S50 s_market_id:B s_geography_class:S20 s_market_desc:S100 s_market_manager:S50 s_division_id:B s_division_name:S50 s_company_id:B s_company_name:S50 s_street_number:S10 s_street_name:S50 s_street_type:S20 s_suite_number:S20 s_city:S50 s_county:S50 s_state:S10 s_zip:S10 s_country:S20 s_gmt_offset:P s_tax_percentage:P"],
  ["call_center", "cc_call_center_sk:B cc_call_center_id:S20 cc_rec_start_date:DT cc_rec_end_date:DT cc_closed_date_sk:B cc_open_date_sk:B cc_name:S50 cc_class:S50 cc_employees:B cc_sq_ft:B cc_hours:S20 cc_manager:S50 cc_mkt_id:B cc_mkt_class:S50 cc_mkt_desc:S100 cc_market_manager:S50 cc_division:B cc_division_name:S50 cc_company:B cc_company_name:S50 cc_street_number:S10 cc_street_name:S50 cc_street_type:S20 cc_suite_number:S20 cc_city:S50 cc_county:S50 cc_state:S10 cc_zip:S10 cc_country:S20 cc_gmt_offset:P cc_tax_percentage:P"],
  ["catalog_page", "cp_catalog_page_sk:B cp_catalog_page_id:S20 cp_start_date_sk:B cp_end_date_sk:B cp_department:S50 cp_catalog_number:B cp_catalog_page_number:B cp_description:S100 cp_type:S100"],
  ["web_site", "web_site_sk:B web_site_id:S20 web_rec_start_date:DT web_rec_end_date:DT web_name:S50 web_open_date_sk:B web_close_date_sk:B web_class:S50 web_manager:S50 web_mkt_id:B web_mkt_class:S50 web_mkt_desc:S100 web_market_manager:S50 web_company_id:B web_company_name:S50 web_street_number:S10 web_street_name:S50 web_street_type:S20 web_suite_number:S20 web_city:S50 web_county:S50 web_state:S10 web_zip:S10 web_country:S20 web_gmt_offset:P web_tax_percentage:P"],
  ["web_page", "wp_web_page_sk:B wp_web_page_id:S20 wp_rec_start_date:DT wp_rec_end_date:DT wp_creation_date_sk:B wp_access_date_sk:B wp_autogen_flag:S10 wp_customer_sk:B wp_url:S100 wp_type:S50 wp_char_count:B wp_link_count:B wp_image_count:B wp_max_ad_count:I"],
  ["warehouse", "w_warehouse_sk:B w_warehouse_id:S20 w_warehouse_name:S50 w_warehouse_sq_ft:B w_street_number:S10 w_street_name:S50 w_street_type:S20 w_suite_number:S20 w_city:S50 w_county:S50 w_state:S10 w_zip:S10 w_country:S20 w_gmt_offset:P"],
  ["ship_mode", "sm_ship_mode_sk:B sm_ship_mode_id:S20 sm_type:S50 sm_code:S20 sm_carrier:S20 sm_contract:S50"],
  ["reason", "r_reason_sk:B r_reason_id:S20 r_reason_desc:S100"],
  ["promotion", "p_promo_sk:B p_promo_id:S20 p_start_date_sk:B p_end_date_sk:B p_item_sk:B p_cost:L p_response_target:B p_promo_name:S50 p_channel_dmail:S10 p_channel_email:S10 p_channel_catalog:S10 p_channel_tv:S10 p_channel_radio:S10 p_channel_press:S10 p_channel_event:S10 p_channel_demo:S10 p_channel_details:S100 p_purpose:S20 p_discount_active:S10"],
  ["inventory", "inv_date_sk:B inv_item_sk:B inv_warehouse_sk:B inv_quantity_on_hand:I"],
  ["store_sales", "ss_sold_date_sk:B ss_sold_time_sk:B ss_item_sk:B ss_customer_sk:B ss_cdemo_sk:B ss_hdemo_sk:B ss_addr_sk:B ss_store_sk:B ss_promo_sk:B ss_ticket_number:B ss_quantity:B ss_wholesale_cost:M ss_list_price:M ss_sales_price:M ss_ext_discount_amt:M ss_ext_sales_price:M ss_ext_wholesale_cost:M ss_ext_list_price:M ss_ext_tax:M ss_coupon_amt:M ss_net_paid:M ss_net_paid_inc_tax:M ss_net_profit:M"],
  ["store_returns", "sr_returned_date_sk:B sr_return_time_sk:B sr_item_sk:B sr_customer_sk:B sr_cdemo_sk:B sr_hdemo_sk:B sr_addr_sk:B sr_store_sk:B sr_reason_sk:B sr_ticket_number:B sr_return_quantity:B sr_return_amt:M sr_return_tax:M sr_return_amt_inc_tax:M sr_fee:M sr_return_ship_cost:M sr_refunded_cash:M sr_reversed_charge:M sr_store_credit:M sr_net_loss:M"],
  ["catalog_sales", "cs_sold_date_sk:B cs_sold_time_sk:B cs_ship_date_sk:B cs_bill_customer_sk:B cs_bill_cdemo_sk:B cs_bill_hdemo_sk:B cs_bill_addr_sk:B cs_ship_customer_sk:B cs_ship_cdemo_sk:B cs_ship_hdemo_sk:B cs_ship_addr_sk:B cs_call_center_sk:B cs_catalog_page_sk:B cs_ship_mode_sk:B cs_warehouse_sk:B cs_item_sk:B cs_promo_sk:B cs_order_number:B cs_quantity:B cs_wholesale_cost:M cs_list_price:M cs_sales_price:M cs_ext_discount_amt:M cs_ext_sales_price:M cs_ext_wholesale_cost:M cs_ext_list_price:M cs_ext_tax:M cs_coupon_amt:M cs_ext_ship_cost:M cs_net_paid:M cs_net_paid_inc_tax:M cs_net_paid_inc_ship:M cs_net_paid_inc_ship_tax:M cs_net_profit:M"],
  ["catalog_returns", "cr_returned_date_sk:B cr_returned_time_sk:B cr_item_sk:B cr_refunded_customer_sk:B cr_refunded_cdemo_sk:B cr_refunded_hdemo_sk:B cr_refunded_addr_sk:B cr_returning_customer_sk:B cr_returning_cdemo_sk:B cr_returning_hdemo_sk:B cr_returning_addr_sk:B cr_call_center_sk:B cr_catalog_page_sk:B cr_ship_mode_sk:B cr_warehouse_sk:B cr_reason_sk:B cr_order_number:B cr_return_quantity:B cr_return_amount:M cr_return_tax:M cr_return_amt_inc_tax:M cr_fee:M cr_return_ship_cost:M cr_refunded_cash:M cr_reversed_charge:M cr_store_credit:M cr_net_loss:M"],
  ["web_sales", "ws_sold_date_sk:B ws_sold_time_sk:B ws_ship_date_sk:B ws_item_sk:B ws_bill_customer_sk:B ws_bill_cdemo_sk:B ws_bill_hdemo_sk:B ws_bill_addr_sk:B ws_ship_customer_sk:B ws_ship_cdemo_sk:B ws_ship_hdemo_sk:B ws_ship_addr_sk:B ws_web_page_sk:B ws_web_site_sk:B ws_ship_mode_sk:B ws_warehouse_sk:B ws_promo_sk:B ws_order_number:B ws_quantity:B ws_wholesale_cost:M ws_list_price:M ws_sales_price:M ws_ext_discount_amt:M ws_ext_sales_price:M ws_ext_wholesale_cost:M ws_ext_list_price:M ws_ext_tax:M ws_coupon_amt:M ws_ext_ship_cost:M ws_net_paid:M ws_net_paid_inc_tax:M ws_net_paid_inc_ship:M ws_net_paid_inc_ship_tax:M ws_net_profit:M"],
  ["web_returns", "wr_returned_date_sk:B wr_returned_time_sk:B wr_item_sk:B wr_refunded_customer_sk:B wr_refunded_cdemo_sk:B wr_refunded_hdemo_sk:B wr_refunded_addr_sk:B wr_returning_customer_sk:B wr_returning_cdemo_sk:B wr_returning_hdemo_sk:B wr_returning_addr_sk:B wr_web_page_sk:B wr_reason_sk:B wr_order_number:B wr_return_quantity:B wr_return_amt:M wr_return_tax:M wr_return_amt_inc_tax:M wr_fee:M wr_return_ship_cost:M wr_refunded_cash:M wr_reversed_charge:M wr_account_credit:M wr_net_loss:M"],
].map(([name, spec]) => ({ name, cols: exCols(spec) }));

function exRandom(seed) {
  let a = seed >>> 0;
  const next = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const int = (lo, hi) => lo + Math.floor(next() * (hi - lo + 1));
  const pick = (list) => list[Math.floor(next() * list.length)];
  /* mostly from the first `hot` entries of a list: sales cluster on some customers, items and days, so the channels meet */
  const skew = (list, hot, share) => (next() < share ? list[Math.floor(next() * Math.min(hot, list.length))] : pick(list));
  return { next, int, pick, skew, chance: (p) => next() < p };
}

/** A money value in cents as the text of a DECIMAL with two places. */
const exMoney = (cents) => ({ money: Math.round(cents) });
/** A TPC-DS-style business id: 16 letters, the number in the last eight. */
function exId(n) {
  let s = "";
  for (let k = 0; k < 8; k++) { s = String.fromCharCode(65 + (n % 16)) + s; n = Math.floor(n / 16); }
  return "AAAAAAAA" + s;
}

const EX_DAY = 86400000;
const exDays = (y, m, d) => Math.round((Date.UTC(y, m - 1, d) - Date.UTC(1900, 0, 1)) / EX_DAY);
const exDateSk = (days) => 2415021 + days;
const EX_DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/* the words the queries compare with, and others around them */
const EX_STATES = ["TN", "GA", "TX", "OH", "OR", "NM", "KY", "VA", "MS", "CA", "WA", "IN", "ND", "OK", "CO", "MN", "WI", "CT", "LA", "IA", "AR", "NJ", "IL", "NY", "MI", "AL"];
const EX_COUNTIES = ["Williamson County", "Rush County", "Toole County", "Jefferson County", "Dona Ana County", "La Porte County", "Orange County", "Bronx County", "Franklin Parish", "Walker County", "Ziebach County", "Fairfield County"];
const EX_CITIES = ["Fairview", "Midway", "Edgewood", "Oak Grove", "Five Points", "Pleasant Hill", "Centerville", "Riverside", "Greenwood", "Union"];
const EX_ZIPS = ["85669", "86197", "88274", "83405", "86475", "85392", "85460", "80348", "81792", "24128", "76232", "65084", "87816", "83926", "77556", "20548", "26231", "43848", "15126", "91137"];
const EX_STREETS = ["Main", "Oak", "Park", "Maple", "Cedar", "Elm", "Lake", "Hill", "Church", "Walnut", "Spring", "Sunset"];
const EX_STREET_TYPES = ["Street", "Avenue", "Boulevard", "Circle", "Court", "Drive", "Lane", "Parkway", "Road", "Way"];
const EX_CATEGORIES = [
  ["Books", ["reference", "self-help", "computers", "fiction", "history"]],
  ["Children", ["infants", "newborn", "school-uniforms", "toddlers"]],
  ["Electronics", ["portable", "stereo", "personal", "musical", "televisions"]],
  ["Home", ["accessories", "bedding", "decor", "furniture", "kids"]],
  ["Jewelry", ["birdal", "bracelets", "estate", "rings", "gold"]],
  ["Men", ["pants", "shirts", "accessories", "sports-apparel"]],
  ["Music", ["classical", "pop", "rock", "country"]],
  ["Shoes", ["athletic", "kids", "mens", "womens"]],
  ["Sports", ["football", "baseball", "golf", "outdoor", "fitness"]],
  ["Women", ["dresses", "maternity", "fragrances", "swimwear"]],
];
const EX_BRANDS = ["scholaramalgamalg #14", "scholaramalgamalg #7", "exportiunivamalg #9", "scholaramalgamalg #9", "amalgimporto #1", "edu packscholar #1", "exportiimporto #1", "importoamalg #1", "corpnameless #3", "brandbrand #4", "univunivamalg #2", "maxicorp #8"];
const EX_COLORS = ["peach", "powder", "khaki", "brown", "honeydew", "floral", "deep", "light", "cornflower", "midnight", "snow", "cyan", "papaya", "orange", "frosted", "forest", "ghost", "slate", "blanched", "burnished", "purple", "burlywood", "indian", "spring", "medium", "chiffon", "lace", "navy"];
const EX_UNITS = ["Ounce", "Oz", "Bunch", "Ton", "N/A", "Dozen", "Box", "Pound", "Pallet", "Gross", "Cup", "Dram", "Each", "Tbl", "Lb", "Case"];
const EX_SIZES = ["medium", "extra large", "N/A", "small", "petite", "large", "economy"];
const EX_MANUFACT_IDS = [128, 677, 129, 977, 350, 940, 270, 738, 694, 821, 808, 423, 745, 752, 760, 771, 778, 5, 49, 612];
const EX_HOT_DEMOGRAPHICS = [["M", "S", "College"], ["M", "M", "Advanced Degree"], ["F", "S", "College"], ["M", "W", "2 yr Degree"], ["F", "M", "4 yr Degree"], ["M", "D", "2 yr Degree"], ["F", "M", "Unknown"], ["M", "W", "Advanced Degree"], ["F", "D", "Primary"], ["F", "S", "Unknown"]];
const EX_EDUCATION = ["College", "Advanced Degree", "2 yr Degree", "4 yr Degree", "Unknown", "Primary", "Secondary"];
const EX_MARITAL = ["S", "M", "W", "D", "U"];
const EX_BUY_POTENTIAL = [">10000", "Unknown", "501-1000", "1001-5000", "5001-10000", "0-500"];
const EX_FIRST = ["James", "Mary", "John", "Linda", "Robert", "Maria", "David", "Susan", "Carlos", "Anna", "Wei", "Fatima", "Kenji", "Olga", "Tom", "Lucy"];
const EX_LAST = ["Smith", "Johnson", "Garcia", "Brown", "Lee", "Martin", "Clark", "Lopez", "Young", "King", "Wright", "Scott", "Green", "Baker"];
const EX_COUNTRIES = ["UNITED STATES", "CANADA", "MEXICO", "GERMANY", "JAPAN", "BRAZIL", "INDIA", "FRANCE"];
const EX_STORE_NAMES = ["ese", "ought", "able", "bar", "eing", "anti"];

/** The rows of every table, the same every time: { table: [[value, ...], ...] }. Dates are { date: "YYYY-MM-DD" }, money { money: cents }. */
export function tpcdsRows() {
  const r = exRandom(20260928);
  const out = {};

  /* dates: the first of every month over 1998-2002, and the days some queries name (their weeks) */
  const dates = [];
  const addDate = (y, m, d) => { const days = exDays(y, m, d); if (!dates.some((x) => x.days === days)) dates.push({ y, m, d, days }); };
  for (let y = 1998; y <= 2002; y++) for (let m = 1; m <= 12; m++) addDate(y, m, 1);
  for (const [y, m, d] of [[2000, 1, 3], [2000, 6, 30], [2000, 9, 27], [2000, 11, 17], [2001, 1, 6], [2001, 2, 8], [2002, 2, 10], [2000, 8, 26], [1999, 3, 6]]) addDate(y, m, d);
  dates.sort((a, b) => a.days - b.days);
  out.date_dim = dates.map((x) => {
    const sk = exDateSk(x.days), dow = (x.days + 1) % 7, q = Math.ceil(x.m / 3);
    const week = Math.floor((x.days + 1) / 7) + 1, month = (x.y - 1900) * 12 + x.m - 1, quarter = (x.y - 1900) * 4 + q;
    const last = new Date(Date.UTC(x.y, x.m, 0)).getUTCDate();
    const holiday = (x.m === 1 && x.d === 1) || (x.m === 7 && x.d === 4) || (x.m === 12 && x.d === 25) ? "Y" : "N";
    return [sk, exId(sk), { date: x.y + "-" + String(x.m).padStart(2, "0") + "-" + String(x.d).padStart(2, "0") }, month, week, quarter, x.y, dow, x.m, x.d, q, x.y, quarter, week,
      EX_DAY_NAMES[dow], x.y + "Q" + q, holiday, dow === 0 || dow === 6 ? "Y" : "N", "N", exDateSk(exDays(x.y, x.m, 1)), exDateSk(exDays(x.y, x.m, last)), sk - 365, sk - 91, "N", "N", "N", "N", "N"];
  });
  const dateSks = out.date_dim.map((row) => row[0]);
  const dateOf = new Map(dates.map((x) => [exDateSk(x.days), x]));
  /* the next day of the list at least `gap` days later, for ship and return dates */
  const later = (sk, gap) => dateSks.find((d) => d >= sk + gap) ?? null;

  /* times: two a hour from 6 to 22 */
  out.time_dim = [];
  for (let h = 6; h <= 22; h++) for (const mi of [10, 40]) {
    const sec = h * 3600 + mi * 60;
    out.time_dim.push([sec, exId(sec), sec, h, mi, 0, h < 12 ? "AM" : "PM", h < 16 ? "first" : "second", h < 12 ? "morning" : h < 17 ? "afternoon" : "evening", h >= 6 && h <= 9 ? "breakfast" : h >= 11 && h <= 13 ? "lunch" : h >= 17 && h <= 20 ? "dinner" : null]);
  }
  const timeSks = out.time_dim.map((row) => row[0]);

  out.income_band = Array.from({ length: 20 }, (_, i) => [i + 1, i * 10000 + (i ? 1 : 0), (i + 1) * 10000]);
  out.household_demographics = Array.from({ length: 48 }, (_, i) => [i + 1, (i % 20) + 1, EX_BUY_POTENTIAL[i % EX_BUY_POTENTIAL.length], i % 10, Math.floor(i / 10) % 5]);
  /* the demographics the queries ask for first: sales mostly have one of them */
  const cdemo = EX_HOT_DEMOGRAPHICS.slice();
  for (const g of ["M", "F"]) for (const ms of EX_MARITAL) for (const ed of EX_EDUCATION) if (!cdemo.some((x) => x.join() === [g, ms, ed].join())) cdemo.push([g, ms, ed]);
  const cdemoIds = cdemo.map((_x, i) => i + 1), hotDemo = () => r.skew(cdemoIds, EX_HOT_DEMOGRAPHICS.length, 0.6);
  out.customer_demographics = cdemo.map(([g, ms, ed], i) => [i + 1, g, ms, ed, 500 * ((i % 20) + 1), ["Good", "High Risk", "Low Risk", "Unknown"][i % 4], i % 7, (i * 3) % 7, (i * 5) % 7]);

  out.customer_address = Array.from({ length: 80 }, (_, i) => {
    const state = i < 20 ? EX_STATES[i % 6] : r.pick(EX_STATES);
    return [i + 1, exId(i + 1), String(r.int(1, 999)), r.pick(EX_STREETS) + " " + r.pick(EX_STREETS), r.pick(EX_STREET_TYPES), r.chance(0.3) ? "Suite " + r.int(1, 49) * 10 : "",
      r.pick(EX_CITIES), state === "TN" && i < 20 ? "Williamson County" : r.skew(EX_COUNTIES, 4, 0.6), state, r.chance(0.6) ? r.pick(EX_ZIPS) : String(r.int(10000, 99999)), "United States", exMoney([-500, -600, -700, -800][i % 4]), ["apartment", "condo", "single family"][i % 3]];
  });
  const custCount = 100;
  out.customer = Array.from({ length: custCount }, (_, i) => {
    const first = r.pick(EX_FIRST), last = r.pick(EX_LAST);
    return [i + 1, exId(i + 1), hotDemo(), r.int(1, out.household_demographics.length), r.int(1, out.customer_address.length), r.pick(dateSks), r.pick(dateSks),
      r.pick(["Mr.", "Mrs.", "Ms.", "Dr.", "Sir", "Miss"]), first, last, r.chance(0.5) ? "Y" : "N", r.int(1, 28), r.int(1, 12), r.int(1924, 1992), r.pick(EX_COUNTRIES), null,
      first + "." + last + "@example.com", r.pick(dateSks)];
  });

  out.item = Array.from({ length: 64 }, (_, i) => {
    const [cat, classes] = EX_CATEGORIES[i % EX_CATEGORIES.length], ci = Math.floor(i / EX_CATEGORIES.length) % classes.length;
    const bi = i % EX_BRANDS.length, price = [120, 7500, 7000, 9000, 6500, 7200, 8100, 5200, 1500, 2999, 350, 12000][i % 12] + r.int(0, 20);
    const mid = EX_MANUFACT_IDS[i % EX_MANUFACT_IDS.length];
    return [i + 1, exId(i + 1), { date: "1997-10-27" }, null, "An example item: " + cat.toLowerCase() + ", " + classes[ci], exMoney(price), exMoney(Math.round(price * 0.6)),
      1000000 + bi, EX_BRANDS[bi], ci + 1, classes[ci], (i % EX_CATEGORIES.length) + 1, cat, mid, "manufact" + mid, EX_SIZES[i % EX_SIZES.length], "formulation" + (i % 9),
      EX_COLORS[i % EX_COLORS.length], EX_UNITS[i % EX_UNITS.length], "Unknown", [1, 8, 28, 1, 3, 1, 12, 1][i % 8], "product" + (i + 1)];
  });
  const itemCount = out.item.length;

  out.store = EX_STORE_NAMES.map((name, i) => [i + 1, exId(i + 1), { date: "1997-03-13" }, null, null, name, 200 + i * 19, 5000000 + i * 100000, "8AM-10PM", "Manager " + (i + 1), [8, 8, 2, 6, 8, 3][i], "Unknown",
    "A store of the example data", "Market manager " + (i + 1), 1, "Unknown", 1, "Unknown", String(100 + i), EX_STREETS[i] + " " + EX_STREETS[i + 1], "Street", "Suite " + (i + 1) * 10,
    ["Fairview", "Midway", "Fairview", "Midway", "Oak Grove", "Riverside"][i], ["Williamson County", "Williamson County", "Orange County", "Bronx County", "Franklin Parish", "Walker County"][i],
    i < 4 ? "TN" : EX_STATES[i], ["35709", "31904", "38121", "24128", "37010", "76232"][i], "United States", exMoney(-500), exMoney(3 + i)]);
  out.call_center = [1, 2, 3].map((i) => [i, exId(i), { date: "1998-01-01" }, null, null, dateSks[0], ["NY Metro", "Mid Atlantic", "North Midwest"][i - 1], ["large", "medium", "small"][i - 1], 100 * i, 5000 * i, "8AM-4PM",
    "Manager " + i, i, "Example class", "A call center of the example data", "Market manager " + i, i, "Division " + i, 1, "Unknown", String(10 * i), "Oak Street", "Avenue", "Suite " + i,
    "Midway", i === 1 ? "Williamson County" : "Walker County", "TN", "31904", "United States", exMoney(-500), exMoney(i)]);
  out.catalog_page = Array.from({ length: 20 }, (_, i) => [i + 1, exId(i + 1), dateSks[0], dateSks[dateSks.length - 1], "DEPARTMENT", Math.floor(i / 5) + 1, (i % 5) + 1, "A catalog page of the example data", ["monthly", "quarterly", "bi-annual"][i % 3]]);
  out.web_site = [1, 2, 3].map((i) => [i, exId(i), { date: "1997-08-16" }, null, "site_" + (i - 1), dateSks[0], null, "Unknown", "Manager " + i, i, "Example class", "A web site of the example data", "Market manager " + i,
    i, ["pri", "able", "ought"][i - 1], String(i * 7), "Park Avenue", "Way", "Suite " + i * 10, "Midway", "Williamson County", "TN", "31904", "United States", exMoney(-500), exMoney(i)]);
  out.web_page = Array.from({ length: 6 }, (_, i) => [i + 1, exId(i + 1), { date: "1997-09-03" }, null, dateSks[i], dateSks[i + 10], i % 2 ? "Y" : "N", null, "http://www.example.com", ["welcome", "protected", "dynamic", "feedback", "general", "ad"][i],
    5000 + i * 100, 2 + i, 1 + i, i % 4]);
  out.warehouse = [1, 2, 3].map((i) => [i, exId(i), ["Conventional childr", "Important issues liv", "Doors canno"][i - 1], 100000 * i, String(i * 11), "Elm Street", "Road", "Suite " + i * 10, "Fairview", "Williamson County", "TN", "35709", "United States", exMoney(-500)]);
  out.ship_mode = ["DHL", "BARIAN", "UPS", "FEDEX", "USPS", "ZOUROS"].map((carrier, i) => [i + 1, exId(i + 1), ["EXPRESS", "LIBRARY", "OVERNIGHT", "REGULAR", "TWO DAY", "NEXT DAY"][i], ["AIR", "SURFACE", "SEA", "BIKE", "AIR", "SURFACE"][i], carrier, "contract" + i]);
  out.reason = Array.from({ length: 10 }, (_, i) => [i + 1, exId(i + 1), i === 9 ? "reason 28" : ["Package was damaged", "Stopped working", "Did not get it on time", "Not the product that was ordered", "Parts missing", "Did not like the color", "Found a better price in a store", "Gift exchange", "Did not fit"][i]]);
  out.promotion = Array.from({ length: 10 }, (_, i) => [i + 1, exId(i + 1), dateSks[i * 5], dateSks[i * 5 + 40], (i % itemCount) + 1, exMoney(100000), 1, ["ought", "able", "pri", "ese", "anti", "cally", "bar", "eing", "n st", "ation"][i],
    i % 3 ? "N" : "Y", i % 2 ? "Y" : "N", "N", i % 4 ? "N" : "Y", "N", "N", i % 2 ? "Y" : "N", "N", "Example promotion", "Unknown", "N"]);

  /* sales: three channels over the same customers, items and days, so the queries that follow a customer across them meet */
  const custs = Array.from({ length: custCount }, (_, i) => i + 1), items = Array.from({ length: itemCount }, (_, i) => i + 1);
  /* more sales in the months the queries name most */
  const hotDates = dateSks.filter((sk) => [1, 2, 3, 4, 5, 8, 9, 11, 12].includes(dateOf.get(sk).m));
  const saleDate = () => (r.chance(0.6) ? r.pick(hotDates) : r.pick(dateSks));
  const amounts = (qty) => {
    const wholesale = r.int(100, 10000), list = Math.round(wholesale * (1 + r.int(10, 100) / 100)), sale = Math.round(list * r.int(20, 100) / 100);
    const extSale = sale * qty, extWhole = wholesale * qty, extList = list * qty, discount = extList - extSale, coupon = r.chance(0.2) ? Math.round(extSale * r.int(5, 50) / 100) : 0;
    const paid = extSale - coupon, tax = Math.round(paid * 0.08), ship = Math.round(extList * r.int(0, 50) / 100);
    return { wholesale, list, sale, discount, extSale, extWhole, extList, tax, coupon, paid, paidTax: paid + tax, ship, profit: paid - extWhole };
  };
  const promo = () => r.int(1, out.promotion.length);
  const storeRow = (date, time, item, cust, cdemo, hdemo, addr, store, ticket, qty, a) => [date, time, item, cust, cdemo, hdemo, addr, store, promo(), ticket, qty,
    exMoney(a.wholesale), exMoney(a.list), exMoney(a.sale), exMoney(a.discount), exMoney(a.extSale), exMoney(a.extWhole), exMoney(a.extList), exMoney(a.tax), exMoney(a.coupon), exMoney(a.paid), exMoney(a.paidTax), exMoney(a.profit)];
  const storeReturn = (s, qty, date) => {
    const amt = Math.round(s[13].money * qty), tax = Math.round(amt * 0.08), fee = r.int(50, 10000), ship = r.int(0, 5000);
    return [date ?? later(s[0], 5) ?? s[0], r.pick(timeSks), s[2], s[3], s[4], s[5], s[6], s[7], r.int(1, out.reason.length), s[9], qty, exMoney(amt), exMoney(tax), exMoney(amt + tax), exMoney(fee), exMoney(ship),
      exMoney(Math.round(amt * 0.5)), exMoney(Math.round(amt * 0.2)), exMoney(Math.round(amt * 0.3)), exMoney(ship + fee + Math.round(amt * 0.1))];
  };
  const catalogRow = (date, time, ship, cust, c, shipCust, sc, item, no, qty, a) => [date, time, ship, cust, c[2], c[3], c[4], shipCust, sc[2], sc[3], r.chance(0.03) ? null : sc[4], r.int(1, 3), r.int(1, out.catalog_page.length),
    r.int(1, out.ship_mode.length), r.int(1, 3), item, promo(), no, qty, exMoney(a.wholesale), exMoney(a.list), exMoney(a.sale), exMoney(a.discount), exMoney(a.extSale), exMoney(a.extWhole),
    exMoney(a.extList), exMoney(a.tax), exMoney(a.coupon), exMoney(a.ship), exMoney(a.paid), exMoney(a.paidTax), exMoney(a.paid + a.ship), exMoney(a.paidTax + a.ship), exMoney(a.profit - a.ship)];
  const catalogReturn = (s, qty, date) => {
    const amt = Math.round(s[21].money * qty), tax = Math.round(amt * 0.08), fee = r.int(50, 10000), ship = r.int(0, 5000);
    return [date ?? later(s[2] ?? s[0], 3) ?? s[0], r.pick(timeSks), s[15], s[3], s[4], s[5], s[6], s[7], s[8], s[9], s[10], s[11], s[12], s[13], s[14], r.int(1, out.reason.length), s[17], qty,
      exMoney(amt), exMoney(tax), exMoney(amt + tax), exMoney(fee), exMoney(ship), exMoney(Math.round(amt * 0.5)), exMoney(Math.round(amt * 0.2)), exMoney(Math.round(amt * 0.3)), exMoney(ship + fee)];
  };
  const webRow = (date, time, ship, cust, c, shipCust, sc, item, no, qty, a) => [date, time, ship, item, cust, c[2], c[3], c[4], r.chance(0.03) ? null : shipCust, sc[2], sc[3], sc[4], r.int(1, out.web_page.length), r.int(1, 3),
    r.int(1, out.ship_mode.length), r.int(1, 3), promo(), no, qty, exMoney(a.wholesale), exMoney(a.list), exMoney(a.sale), exMoney(a.discount), exMoney(a.extSale), exMoney(a.extWhole),
    exMoney(a.extList), exMoney(a.tax), exMoney(a.coupon), exMoney(a.ship), exMoney(a.paid), exMoney(a.paidTax), exMoney(a.paid + a.ship), exMoney(a.paidTax + a.ship), exMoney(a.profit - a.ship)];
  const webReturn = (s, qty, date) => {
    const amt = Math.round(s[21].money * qty), tax = Math.round(amt * 0.08), fee = r.int(50, 10000), ship = r.int(0, 5000);
    return [date ?? later(s[2] ?? s[0], 3) ?? s[0], r.pick(timeSks), s[3], s[4], s[5], s[6], s[7], s[8] ?? s[4], s[9], s[10], s[11], s[12], r.int(1, out.reason.length), s[17], qty,
      exMoney(amt), exMoney(tax), exMoney(amt + tax), exMoney(fee), exMoney(ship), exMoney(Math.round(amt * 0.5)), exMoney(Math.round(amt * 0.2)), exMoney(Math.round(amt * 0.3)), exMoney(ship + fee)];
  };
  /* one day of 1999-2001, for the queries that look at those years */
  const midDates = dateSks.filter((sk) => { const y = dateOf.get(sk).y; return y >= 1999 && y <= 2001; });

  out.store_sales = [];
  let ticket = 0;
  while (out.store_sales.length < 520) {
    ticket++;
    /* now and then a big basket, from a household with more dependants than vehicles, at a Williamson County store */
    const big = ticket % 40 === 7;
    const lines = big ? 16 : r.int(1, 4), date = big ? r.pick(midDates) : saleDate(), time = r.pick(timeSks), cust = r.skew(custs, 30, 0.6), c = out.customer[cust - 1];
    const store = big ? 1 : r.chance(0.02) ? null : r.int(1, out.store.length), hdemo = big ? 13 : r.chance(0.5) ? c[3] : r.int(1, out.household_demographics.length), cdemo2 = r.chance(0.5) ? c[2] : hotDemo();
    for (let l = 0; l < lines; l++) {
      const qty = r.int(1, 100);
      out.store_sales.push(storeRow(date, time, r.skew(items, 20, 0.5), cust, cdemo2, hdemo, r.chance(0.05) ? null : r.chance(0.7) ? c[4] : r.int(1, out.customer_address.length), store, ticket, qty, amounts(qty)));
    }
  }
  out.store_returns = out.store_sales.filter(() => r.chance(0.15)).map((s) => storeReturn(s, r.int(1, s[10])));
  const channel = (n, order) => {
    const rows = [];
    let no = 0;
    while (rows.length < n) {
      no++;
      const lines = r.int(1, 3), date = saleDate(), cust = r.skew(custs, 30, 0.6), c = out.customer[cust - 1], shipCust = r.chance(0.8) ? cust : r.pick(custs), sc = out.customer[shipCust - 1];
      for (let l = 0; l < lines; l++) {
        const qty = r.int(1, 100), a = amounts(qty);
        rows.push(order(date, r.pick(timeSks), later(date, r.int(1, 120)) ?? date, cust, c, shipCust, sc, r.skew(items, 20, 0.5), no, qty, a));
      }
    }
    return rows;
  };
  out.catalog_sales = channel(220, catalogRow);
  /* a store return bought again from the catalog by the same customer, some weeks later */
  let orderNo = Math.max(...out.catalog_sales.map((s) => s[17]));
  for (const sr of out.store_returns) {
    if (sr[3] === null || !r.chance(0.6)) continue;
    const date = later(sr[0], r.int(1, 60)) ?? sr[0], c = out.customer[sr[3] - 1], qty = r.int(1, 100);
    out.catalog_sales.push(catalogRow(date, r.pick(timeSks), later(date, r.int(1, 120)) ?? date, sr[3], c, sr[3], c, sr[2], ++orderNo, qty, amounts(qty)));
  }
  out.catalog_returns = out.catalog_sales.filter(() => r.chance(0.15)).map((s) => catalogReturn(s, r.int(1, s[18])));
  out.web_sales = channel(250, webRow);
  out.web_returns = out.web_sales.filter(() => r.chance(0.15)).map((s) => webReturn(s, r.int(1, s[18])));

  /* inventory: the first items, each in one warehouse, on every day of 2000 and early 2001: low and high counts in turn, so
     a month's counts vary as much as the queries look for */
  out.inventory = [];
  const invDays = dateSks.filter((sk) => { const x = dateOf.get(sk); return x.y === 2000 || (x.y === 2001 && x.m <= 2); });
  for (const d of invDays) for (let it = 1; it <= 16; it++) out.inventory.push([d, it, (it % 3) + 1, r.chance(0.5) ? r.int(0, 60) : r.int(100, 1000)]);

  exPlant(out, { r, dateSk: (y, m, d) => exDateSk(exDays(y, m, d)), later, timeSks, amounts, storeRow, storeReturn, catalogRow, catalogReturn, webRow, webReturn, nextTicket: () => ++ticket, nextOrder: () => ++orderNo });
  return out;
}

/**
 * A few rows made on purpose, each for a query whose conditions random rows seldom meet together: said by the query it is
 * for. The amounts are fixed where a query compares them (equal revenue across channels, a return over 10,000).
 */
function exPlant(out, h) {
  const { r, dateSk, later } = h;
  const cust = (sk) => out.customer[sk - 1];
  const fixed = (qty, saleCents, wholesaleCents) => {
    const list = saleCents + 500, extSale = saleCents * qty, extWhole = wholesaleCents * qty, extList = list * qty, tax = Math.round(extSale * 0.08);
    return { wholesale: wholesaleCents, list, sale: saleCents, discount: extList - extSale, extSale, extWhole, extList, tax, coupon: 0, paid: extSale, paidTax: extSale + tax, ship: 1000, profit: extSale - extWhole };
  };
  const t = () => r.pick(h.timeSks);
  const stateOf = (c) => out.customer_address[c[4] - 1][8];
  const inState = (st) => out.customer.filter((c) => stateOf(c) === st).map((c) => c[0]);

  /* q30, q81: customers living in GA who return more than their state's average (web in 2002, catalog in 2000) */
  inState("GA").slice(0, 3).forEach((sk, k) => {
    const c = cust(sk), qty = 10 + k * 30;
    const ws = h.webRow(dateSk(2002, 1 + k, 1), t(), dateSk(2002, 2 + k, 1), sk, c, sk, c, 3 + k, h.nextOrder(), qty, fixed(qty, 4000, 1000));
    ws[8] = sk; out.web_sales.push(ws); out.web_returns.push(h.webReturn(ws, qty, dateSk(2002, 3 + k, 1)));
    const cs = h.catalogRow(dateSk(2000, 1 + k, 1), t(), dateSk(2000, 2 + k, 1), sk, c, sk, c, 3 + k, h.nextOrder(), qty, fixed(qty, 4000, 1000));
    cs[10] = c[4]; out.catalog_sales.push(cs); out.catalog_returns.push(h.catalogReturn(cs, qty, dateSk(2000, 3 + k, 1)));
  });
  /* q49: in December 2001, a sale in each channel mostly returned, the return over 10,000 */
  for (let k = 0; k < 3; k++) {
    const sk = 1 + k, c = cust(sk), day = dateSk(2001, 12, 1);
    const ss = h.storeRow(day, t(), 7 + k, sk, c[2], c[3], c[4], 2, h.nextTicket(), 90, fixed(90, 15000, 5000));
    out.store_sales.push(ss); out.store_returns.push(h.storeReturn(ss, 80, dateSk(2002, 1, 1)));
    const cs = h.catalogRow(day, t(), dateSk(2002, 1, 1), sk, c, sk, c, 7 + k, h.nextOrder(), 90, fixed(90, 15000, 5000));
    out.catalog_sales.push(cs); out.catalog_returns.push(h.catalogReturn(cs, 80, dateSk(2002, 1, 1)));
    const ws = h.webRow(day, t(), dateSk(2002, 1, 1), sk, c, sk, c, 7 + k, h.nextOrder(), 90, fixed(90, 15000, 5000));
    ws[8] = sk; out.web_sales.push(ws); out.web_returns.push(h.webReturn(ws, 80, dateSk(2002, 1, 1)));
  }
  /* q54: a customer of Williamson County, TN buys maternity wear from the catalog in December 1998, then shops in the store there */
  const local = out.customer.find((c) => { const a = out.customer_address[c[4] - 1]; return a[8] === "TN" && a[7] === "Williamson County"; });
  if (local) {
    const sk = local[0];
    out.catalog_sales.push(h.catalogRow(dateSk(1998, 12, 1), t(), dateSk(1999, 1, 1), sk, local, sk, local, 20, h.nextOrder(), 2, fixed(2, 3000, 1000)));
    for (const m of [1, 2, 3]) out.store_sales.push(h.storeRow(dateSk(1999, m, 1), t(), 11 + m, sk, local[2], local[3], local[4], 1, h.nextTicket(), 5, fixed(5, 2000 + m * 700, 800)));
  }
  /* q58: one item that sells for the same in every channel in the week of 2000-01-03 */
  const week = dateSk(2000, 1, 3);
  out.store_sales.push(h.storeRow(week, t(), 5, 4, cust(4)[2], cust(4)[3], cust(4)[4], 3, h.nextTicket(), 1, fixed(1, 10000, 4000)));
  out.catalog_sales.push(h.catalogRow(week, t(), dateSk(2000, 2, 1), 4, cust(4), 4, cust(4), 5, h.nextOrder(), 1, fixed(1, 10000, 4000)));
  out.web_sales.push(h.webRow(week, t(), dateSk(2000, 2, 1), 4, cust(4), 4, cust(4), 5, h.nextOrder(), 1, fixed(1, 10000, 4000)));
  /* q83: one item returned in every channel in the weeks of 2000-06-30, 2000-09-27 and 2000-11-17 */
  for (const [m, d] of [[6, 30], [9, 27], [11, 17]]) {
    const sold = dateSk(2000, m, 1), back = dateSk(2000, m, d), c = cust(5);
    const ss = h.storeRow(sold, t(), 6, 5, c[2], c[3], c[4], 3, h.nextTicket(), 20, fixed(20, 2500, 1000));
    out.store_sales.push(ss); out.store_returns.push(h.storeReturn(ss, 4, back));
    const cs = h.catalogRow(sold, t(), sold, 5, c, 5, c, 6, h.nextOrder(), 20, fixed(20, 2500, 1000));
    out.catalog_sales.push(cs); out.catalog_returns.push(h.catalogReturn(cs, 5, back));
    const ws = h.webRow(sold, t(), sold, 5, c, 5, c, 6, h.nextOrder(), 20, fixed(20, 2500, 1000));
    ws[8] = 5; out.web_sales.push(ws); out.web_returns.push(h.webReturn(ws, 6, back));
  }
  /* q91: a returning customer (married, education unknown; buying potential unknown; GMT -7) in November 1998 */
  const c91 = out.customer[98];
  c91[2] = 7; c91[3] = 2; c91[4] = 3;
  const cs91 = h.catalogRow(dateSk(1998, 10, 1), t(), dateSk(1998, 11, 1), 99, c91, 99, c91, 9, h.nextOrder(), 12, fixed(12, 3000, 1000));
  out.catalog_sales.push(cs91); out.catalog_returns.push(h.catalogReturn(cs91, 6, dateSk(1998, 11, 1)));
  /* q72: a catalog order in 1999 (divorced, over 10,000) for an item short in stock that week, shipped weeks later */
  const c72 = cust(6), cs72 = h.catalogRow(dateSk(1999, 3, 1), t(), dateSk(1999, 5, 1), 6, c72, 6, c72, 2, h.nextOrder(), 90, fixed(90, 3000, 1000));
  cs72[4] = 6; cs72[5] = 13;
  out.catalog_sales.push(cs72);
  out.inventory.push([dateSk(1999, 3, 1), 2, 3, 10]);
  /* q19, q55: items of managers 8 and 28 sold in November (1998, 1999) */
  const c7 = cust(7);
  out.store_sales.push(h.storeRow(dateSk(1998, 11, 1), t(), 2, 7, c7[2], c7[3], c7[4], 4, h.nextTicket(), 3, fixed(3, 5000, 2000)));
  out.store_sales.push(h.storeRow(dateSk(1999, 11, 1), t(), 3, 7, c7[2], c7[3], c7[4], 4, h.nextTicket(), 3, fixed(3, 5000, 2000)));
  /* q25, q29: bought in store, returned, bought again from the catalog (April 2001; September 1999) */
  for (const [y, m, back, again] of [[2001, 4, 6, 8], [1999, 9, 10, 11]]) {
    const c = cust(8), ss = h.storeRow(dateSk(y, m, 1), t(), 9, 8, c[2], c[3], c[4], 2, h.nextTicket(), 10, fixed(10, 3000, 1000));
    out.store_sales.push(ss); out.store_returns.push(h.storeReturn(ss, 2, dateSk(y, back, 1)));
    out.catalog_sales.push(h.catalogRow(dateSk(y, again, 1), t(), dateSk(y, again + 1, 1), 8, c, 8, c, 9, h.nextOrder(), 4, fixed(4, 3000, 1000)));
  }
  /* q21: the cheapest items' stock just before and after 2000-03-11, within half of each other */
  for (const row of out.inventory) if ((row[1] === 1 || row[1] === 13) && (row[0] === dateSk(2000, 3, 1) || row[0] === dateSk(2000, 4, 1))) row[3] = row[0] === dateSk(2000, 3, 1) ? 500 : 600;
  /* q60: music sold in September 1998 in every channel to customers at GMT -5 */
  const east = out.customer.find((c) => Number(out.customer_address[c[4] - 1][11].money) === -500);
  if (east) {
    const sk = east[0], day = dateSk(1998, 9, 1);
    out.store_sales.push(h.storeRow(day, t(), 7, sk, east[2], east[3], east[4], 3, h.nextTicket(), 4, fixed(4, 2500, 1000)));
    out.catalog_sales.push(h.catalogRow(day, t(), dateSk(1998, 10, 1), sk, east, sk, east, 7, h.nextOrder(), 4, fixed(4, 2500, 1000)));
    out.web_sales.push(h.webRow(day, t(), dateSk(1998, 10, 1), sk, east, sk, east, 7, h.nextOrder(), 4, fixed(4, 2500, 1000)));
  }
  /* q85: a web return in 2000 by a married customer with an advanced degree in OH, the sale in its price and profit bands */
  const c85 = out.customer[97];
  c85[2] = 2; c85[4] = 4;
  const ws85 = h.webRow(dateSk(2000, 5, 1), t(), dateSk(2000, 6, 1), 98, c85, 98, c85, 11, h.nextOrder(), 2, fixed(2, 12000, 4000));
  ws85[8] = 98; out.web_sales.push(ws85); out.web_returns.push(h.webReturn(ws85, 1, dateSk(2000, 7, 1)));
  /* q6: ten sales in January 2001 to customers of one state, of an item dearer than its category's average by a fifth */
  const priceOf = (it) => it[5].money, byCat = new Map();
  for (const it of out.item) byCat.set(it[12], (byCat.get(it[12]) || []).concat([priceOf(it)]));
  const dear = out.item.find((it) => { const ps = byCat.get(it[12]); return priceOf(it) > 1.2 * (ps.reduce((a, b) => a + b, 0) / ps.length); });
  const tn = inState("TN");
  if (dear && tn.length) for (let k = 0; k < 10; k++) { const sk = tn[k % tn.length], c = cust(sk); out.store_sales.push(h.storeRow(dateSk(2001, 1, 1), t(), dear[0], sk, c[2], c[3], c[4], 1, h.nextTicket(), 1, fixed(1, priceOf(dear), 1000))); }
}

/** A value as an SQL literal both engines read: numbers as written, DATE '...', money with its two places, strings quoted. */
function exLiteral(v) {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number") return String(v);
  if (v.date) return "DATE '" + v.date + "'";
  if (v.money !== undefined) { const neg = v.money < 0, c = Math.abs(v.money); return (neg ? "-" : "") + Math.floor(c / 100) + "." + String(c % 100).padStart(2, "0"); }
  return "'" + String(v).replace(/'/g, "''") + "'";
}

/**
 * The script that makes the example tables: `form` says how its tables are made (application/examples/commands.js: temporary tables),
 * `rows` from tpcdsRows(). Returns { text, tables, rows } with the row count.
 */
export function tpcdsScript(form, rows) {
  const data = rows || tpcdsRows();
  const out = [];
  let count = 0;
  for (const t of TPCDS_TABLES) {
    const list = data[t.name] || [];
    count += list.length;
    const name = form.name(t.name);
    for (const line of form.create(name, t.cols.map(([c, ty]) => c + " " + ty).join(",\n  "))) out.push(line);
    const width = t.cols.length;
    for (const row of list) if (row.length !== width) throw new Error("tpcds example: " + t.name + " row of " + row.length + " values, table of " + width);
    out.push("INSERT INTO " + name + " VALUES\n" + list.map((row) => "  (" + row.map(exLiteral).join(", ") + ")").join(",\n") + ";");
  }
  for (const line of form.after || []) out.push(line);
  return { text: out.join("\n"), tables: TPCDS_TABLES.length, rows: count };
}
